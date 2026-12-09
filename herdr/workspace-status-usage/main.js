// Based on the workspace-status mod that ships with Herdr (Apache License 2.0).
// Changed to show the focused Claude Code session's context % and the plan usage, and a
// toggle for the Session panel (../session-changes) in the right-hand panel.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, theme, run, window, keys, exec, hc, focused, readTextFile, home, checking, notify, layout, nextCommand } from "herdr";

// The Claude Code mod herdr-usage (this repository's plugin) keeps each session's latest
// figures here, with its claude process's pid (claude_pid). Plan limits are per account,
// so the newest session that reports them wins; context % belongs to the focused pane's session.
const USAGE_FOLDER = () => `${home()}/.cache/claude-statusline`;
// Written by ../layout-sync/build_layout.py each time it rebuilds the main-usage layout.
const LAYOUT_STATUS_FILE = () => `${home()}/.cache/herdr-usage/layout-status.json`;
const REFRESH_MS = 20000;
const FOCUS_CHECK_MS = 1000;
// Live sessions rewrite their file every 30 s, so they are always among the newest.
const FILES_TO_SCAN = 20;

// The Session panel's block in the right-hand panel stack, added by ../layout-sync/build_layout.py.
const PANEL_ID = "panel";
const PANEL_STACK_ID = "panel-body";
const SESSION_PANEL_ID = "session";
// Bound in keys.json or the command palette as "workspace-status-usage.toggle-session".
const TOGGLE_SESSION_COMMAND = "toggle-session";

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// null when the shown layout has no Session panel (any layout but main-usage).
function sessionPanelState() {
  const root = layout();
  const panel = findNode(root, PANEL_ID), stack = findNode(root, PANEL_STACK_ID);
  if (!panel || !stack || !findNode(stack, SESSION_PANEL_ID)) return null;
  return { shown: !panel.hidden && stack.active === SESSION_PANEL_ID };
}

function toggleSessionPanel() {
  const state = sessionPanelState();
  if (!state) {
    notify({ title: "Session panel", body: "This layout has no Session panel. Switch to main-usage.", level: "warning" });
    return;
  }
  if (state.shown) {
    run("layout.hide", { id: PANEL_ID });
    return;
  }
  run("layout.select", { stack: PANEL_STACK_ID, child: SESSION_PANEL_ID });
  run("layout.show", { id: PANEL_ID });
}

const clock = (epochSeconds, withDay) => {
  const date = new Date(epochSeconds * 1000);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  // toLocaleDateString ignores { weekday } in this runtime and prints the full date.
  return withDay ? `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getDay()]} ${time}` : time;
};

const focusedAddress = () => {
  const current = focused();
  return current?.shown ?? current?.terminal ?? null;
};

// The pid of the program in the foreground of a Herdr terminal (claude, in an agent pane).
async function foregroundPid(address) {
  if (!address) return null;
  try {
    const result = await hc(["get", address, "--json"]);
    return JSON.parse(result.stdout)?.foreground?.pid ?? null;
  } catch (error) {
    console.log(`workspace-status-usage: could not read terminal ${address}: ${error}`);
    return null;
  }
}

async function readPayloads() {
  const listing = await exec("/bin/sh", ["-c", `ls -t "${USAGE_FOLDER()}"/*.json 2>/dev/null | head -${FILES_TO_SCAN}`]);
  const payloads = [];
  for (const path of listing.stdout.split("\n").filter(Boolean)) {
    try {
      const payload = JSON.parse((await readTextFile(path)) ?? "null");
      if (payload) payloads.push(payload);
    } catch (error) {
      // A file mid-write is skipped; it is whole again on the next refresh.
      console.log(`workspace-status-usage: could not read ${path}: ${error}`);
    }
  }
  return payloads;
}

// The reason the main-usage layout could not follow Herdr's latest main layout, or null.
// No status file means the layout sync isn't installed, which is not a problem to report.
async function readLayoutWarning() {
  try {
    const status = JSON.parse((await readTextFile(LAYOUT_STATUS_FILE())) ?? "null");
    return status && status.ok === false ? String(status.message) : null;
  } catch (error) {
    console.log(`workspace-status-usage: could not read ${LAYOUT_STATUS_FILE()}: ${error}`);
    return null;
  }
}

// Newest first, so after /clear the session's new id wins over the old one with the same pid.
function usageFor(payloads, pid) {
  const withLimits = payloads.find((p) => p.rate_limits?.five_hour || p.rate_limits?.seven_day);
  const session = pid ? payloads.find((p) => p.claude_pid === pid) : null;
  return {
    limits: withLimits?.rate_limits ?? null,
    // undefined: the focused pane isn't a Claude session; null: a session that has no reply yet.
    context: session ? (session.context_window?.used_percentage ?? null) : undefined,
  };
}

export default class WorkspaceStatus extends View {
  init(_props, cx) {
    this.usage = { limits: null, context: undefined };
    this.address = null;
    this.request = 0;
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === TOGGLE_SESSION_COMMAND) toggleSessionPanel();
        cx.notify();
      }
    });
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
    // Switching agents should update ctx at once, not on the next refresh. Reading focus is
    // a plain in-memory call; nothing runs or redraws unless the focused terminal changed.
    cx.timer.every(FOCUS_CHECK_MS, (cx) => {
      if (focusedAddress() !== this.address) this.refresh(cx);
    });
  }

  refresh(cx) {
    const address = focusedAddress();
    this.address = address;
    const request = ++this.request;
    cx.spawn(async (cx) => {
      const [pid, payloads, layoutWarning] = await Promise.all([foregroundPid(address), readPayloads(), readLayoutWarning()]);
      // A newer refresh (another focus change) started meanwhile: its answer is the right one.
      if (request !== this.request) return;
      const usage = { ...usageFor(payloads, pid), layoutWarning };
      // Once per distinct problem, so a lasting one doesn't toast every 20 seconds.
      if (layoutWarning && layoutWarning !== this.notifiedWarning) {
        notify({ title: "Usage bar: Herdr's new layout not applied", body: layoutWarning, level: "warning" });
      }
      this.notifiedWarning = layoutWarning;
      // Every mod redraw repaints the whole window, so skip it when nothing moved. A window
      // passing its reset time counts as a move: it flips from a percent to "reset".
      const now = Date.now();
      const passed = (usageWindow) => Boolean(usageWindow?.resets_at && usageWindow.resets_at * 1000 <= now);
      const shown = JSON.stringify([usage, passed(usage.limits?.five_hour), passed(usage.limits?.seven_day)]);
      if (shown === this.shown) return;
      this.shown = shown;
      this.usage = usage;
      cx.notify();
    });
  }

  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("commands") instead of lying.
  hint(t) {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  percent(t, value) {
    const rounded = Math.round(value);
    const color = rounded >= 80 ? t.ansi1 : rounded >= 50 ? t.ansi3 : t.ansi2;
    return div().text_color(color).child(`${rounded}%`);
  }

  context(t) {
    const value = this.usage.context;
    if (value === undefined) return null;
    return h_flex().gap(5).child("ctx").child(value === null ? div().text_color(t.dim).child("–") : this.percent(t, value));
  }

  limit(t, label, usageWindow, withDay) {
    if (!usageWindow) return null;
    // Past its reset the stored percent belongs to the old window, until a session reports again.
    if (usageWindow.resets_at && usageWindow.resets_at * 1000 <= Date.now()) {
      return h_flex().gap(5).child(label).child(div().text_color(t.dim).child("reset"));
    }
    return h_flex().gap(5).child(label).child(this.percent(t, usageWindow.used_percentage))
      .when(Boolean(usageWindow.resets_at), (el) => el.child(div().text_color(t.dim).child(`↻ ${clock(usageWindow.resets_at, withDay)}`)));
  }

  render() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const list = agents();
    const needs = list.filter(a => a.status === "blocked").length;
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    const context = this.context(t);
    const fiveHour = this.limit(t, "5h", this.usage.limits?.five_hour, false);
    const sevenDay = this.limit(t, "7d", this.usage.limits?.seven_day, true);
    const sessionPanel = sessionPanelState();
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), el => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} ${list.length === 1 ? "agent" : "agents"}`)
        .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`· ${needs} ${needs === 1 ? "needs" : "need"} you`))))
      .child(div().flex_1())
      .when(Boolean(this.usage.layoutWarning), el => el.child(div().id("layout-warning").text_color(t.blocked)
        .on_click(() => notify({ title: "Usage bar: Herdr's new layout not applied", body: this.usage.layoutWarning, level: "warning" }))
        .child("⚠ layout not updated")))
      .when(Boolean(context), el => el.child(context))
      .when(Boolean(fiveHour), el => el.child(fiveHour))
      .when(Boolean(sevenDay), el => el.child(sevenDay))
      .when(Boolean(sessionPanel), el => el.child(h_flex().id("session-toggle").gap(5).items_center().cursor_pointer()
        .text_color(sessionPanel.shown ? t.foreground : t.muted).hover(s => s.text_color(t.foreground))
        .on_click(() => toggleSessionPanel())
        .child(svg("mods/changes/changes.svg").size(12)).child("Session")))
      .child(div().id("palette").text_color(t.dim).on_click(() => run("app.palette")).child(this.hint(t)));
  }
}
