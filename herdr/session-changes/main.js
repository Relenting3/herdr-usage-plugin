// Based on the changes mod that ships with Herdr (Apache License 2.0).
// Changed to follow the focused Claude Code session's git checkout (the worktree it works in,
// not the folder its terminal started in), to list the branch's changes since it left
// origin/main plus uncommitted work, and to mark the files that session changed. Read-only:
// commits go through the session.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, exec, hc, home, readTextFile, watchFolder, theme, settings, window, props, layout, checking } from "herdr";

// Written by this repository's Claude Code mod (hooks/session-changes.ts): per session, its
// claude process id and the checkouts it worked in, newest first, with the files it changed.
const RECORD_FOLDER = () => `${home()}/.cache/claude-session-changes`;
const RECORDS_TO_SCAN = 40;
// The first of these that HEAD shares history with is the base the branch is compared to.
const BASE_REFS = ["origin/main", "origin/master", "main", "master"];
const MAX_FILES = 1000;
const FOCUS_CHECK_MS = 1000;
const RECORD_CHECK_MS = 3000;
const POLL_MS = 10000;
// Watch events come in bursts (an editor save, a checkout): refresh at most this often.
const MIN_REFRESH_GAP_MS = 1500;
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}ᄀ-ᅟ⺀-꓏가-힣︐-︙︰-﹯！-｠￠-￦]/gu;
const baseName = (path) => path.replace(/\/+$/, "").replace(/^.*\//, "");

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Numbers each diff line once, so a frame only draws the rows on screen.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// In the layout's right panel (props.panel) this copy only works while its child is the one shown;
// anywhere else (a pane of its own) it is shown whenever it exists.
function isShown() {
  if (window()?.visible === false) return false;
  if (props()?.panel !== true) return true;
  const root = layout(), panel = findNode(root, "panel"), body = findNode(root, "panel-body");
  return Boolean(panel && !panel.hidden && body?.active === "session");
}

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
    console.log(`session-changes: could not read terminal ${address}: ${error}`);
    return null;
  }
}

async function readRecord(path) {
  try {
    return JSON.parse((await readTextFile(path)) ?? "null");
  } catch (error) {
    // Gone (the session ended or was cleared) or mid-write: the caller looks again.
    console.log(`session-changes: could not read ${path}: ${error}`);
    return null;
  }
}

// The newest record whose claude_pid is `pid`, with its path, or null.
async function findRecord(pid) {
  const listing = await exec("/bin/sh", ["-c", `ls -t "${RECORD_FOLDER()}"/*.json 2>/dev/null | head -${RECORDS_TO_SCAN}`]);
  for (const path of listing.stdout.split("\n").filter(Boolean)) {
    const record = await readRecord(path);
    if (record?.claude_pid === pid && Array.isArray(record.worktrees)) return { path, record };
  }
  return null;
}

// Where the shipped Changes panel looks: the focused pane's folder.
function paneLocation() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || null, on };
}

// The commit to diff "This session only" against: the session's start commit while HEAD still
// descends from it, the point they share after a rebase, or null (gone, or never saved) for HEAD.
async function sessionStart(git, startHead) {
  if (!startHead || !/^[0-9a-f]{40,64}$/.test(startHead)) return null;
  if ((await git(["cat-file", "-e", `${startHead}^{commit}`])).code !== 0) return null;
  if ((await git(["merge-base", "--is-ancestor", startHead, "HEAD"])).code === 0) return startHead;
  const shared = await git(["merge-base", startHead, "HEAD"]);
  return shared.code === 0 ? shared.stdout.trim() || null : null;
}

// `git diff --name-status -z`: "X\0path\0" per file.
function parseNameStatus(stdout) {
  const parts = stdout.split("\0"), files = new Map();
  for (let index = 0; index + 1 < parts.length; index += 2) {
    if (parts[index]) files.set(parts[index + 1], parts[index][0]);
  }
  return files;
}

function parseNumstat(stdout) {
  const stats = new Map();
  for (const entry of stdout.split("\0")) {
    const [added, deleted, ...rest] = entry.split("\t");
    if (!rest.length) continue;
    stats.set(rest.join("\t"), { add: Number(added) || 0, del: Number(deleted) || 0, binary: added === "-" });
  }
  return stats;
}

export default class SessionChanges extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.address = undefined; this.pid = null; this.recordPath = null; this.record = null;
    this.target = null; this.context = null;
    this.files = []; this.rows = []; this.longest = 0; this.gutterChars = 4;
    this.open = null; this.closed = false; this.note = null; this.error = null;
    this.loading = false; this.pickerOpen = false;
    this.mineOnly = localStorage.getItem("mineOnly") === "true";
    this.focusRequest = 0;
    if (checking()) return;
    cx.timer.every(FOCUS_CHECK_MS, cx => {
      if (!isShown()) return;
      if (focusedAddress() !== this.address) this.followFocus(cx);
      else if (this.target?.source === "pane" && JSON.stringify(paneLocation()) !== this.target.paneKey) this.retarget(cx);
      this.refreshIfDue(cx);
    });
    cx.timer.every(RECORD_CHECK_MS, cx => {
      if (isShown() && this.pid) this.rereadRecord(cx);
    });
    if (isShown()) this.followFocus(cx);
  }

  // The focused terminal changed: find its claude process and that session's record.
  followFocus(cx) {
    const address = focusedAddress(), request = ++this.focusRequest;
    this.address = address;
    cx.spawn(async (cx) => {
      const pid = await foregroundPid(address);
      const found = pid ? await findRecord(pid) : null;
      if (request !== this.focusRequest) return;
      this.pid = pid; this.recordPath = found?.path ?? null; this.record = found?.record ?? null;
      this.pickerOpen = false;
      this.retarget(cx);
    });
  }

  // The session may have moved to another checkout, or been cleared (a new record file).
  rereadRecord(cx) {
    const pid = this.pid, request = this.focusRequest;
    cx.spawn(async (cx) => {
      let record = this.recordPath ? await readRecord(this.recordPath) : null;
      let path = this.recordPath;
      if (record?.claude_pid !== pid) {
        const found = await findRecord(pid);
        record = found?.record ?? null; path = found?.path ?? null;
      }
      if (request !== this.focusRequest || pid !== this.pid) return;
      const changed = JSON.stringify(record) !== JSON.stringify(this.record);
      this.recordPath = path; this.record = record;
      if (changed) this.retarget(cx);
    });
  }

  // What to show: the session's chosen checkout, else the focused pane's folder.
  retarget(cx) {
    const worktrees = this.record?.worktrees ?? [];
    let target;
    if (worktrees.length) {
      const sessionId = this.record.session_id;
      const picked = localStorage.getItem(`pick:${sessionId}`);
      // Records written before the Claude mod stopped letting a pass through the shared main
      // checkout make it current can still list it first: prefer the newest checkout with edits.
      const chosen = worktrees.find(w => w.root === picked) ?? worktrees.find(w => w.edited?.length) ?? worktrees[0];
      target = {
        source: "session", sessionId, root: chosen.root, cwd: chosen.root, on: null, edited: new Set(chosen.edited), worktrees,
        sessionOnly: this.mineOnly, startHead: typeof chosen.start_head === "string" ? chosen.start_head : null,
      };
    } else {
      const location = paneLocation();
      target = { source: "pane", root: null, cwd: location.cwd, on: location.on, edited: new Set(), worktrees: [], paneKey: JSON.stringify(location), sessionOnly: false, startHead: null };
    }
    // The base the diff is taken against is part of what is shown: a new one starts a fresh list.
    const key = JSON.stringify([target.source, target.cwd, target.on, target.sessionOnly, target.startHead]);
    const sameFolder = this.context?.key === key;
    this.target = target;
    if (!sameFolder) {
      this.context?.watch?.cancel();
      this.context = { key, dirty: true, lastRefresh: 0, watch: null };
      this.files = []; this.open = null; this.closed = false; this.setLines([]); this.error = null; this.note = null;
      this.base = null; this.branch = null; this.repoRoot = null;
      // A refresh still running for the previous folder never clears this (its context is gone),
      // and while it is set no refresh starts: the panel would sit on "Loading changes…" forever.
      this.loading = false;
    } else {
      // Only the edited set changed: re-mark the files already listed.
      this.files = this.files.map(file => ({ ...file, mine: target.edited.has(file.path) }));
    }
    this.refreshIfDue(cx, !sameFolder);
    cx.notify();
  }

  current(context) {
    return this.context === context;
  }

  watch(root, context, cx) {
    if (context.watching || this.target?.on) return;
    context.watching = true;
    cx.spawn(async cx => {
      try {
        while (this.current(context)) {
          context.watch = watchFolder(root);
          const paths = await context.watch;
          if (paths.length && this.current(context)) { context.dirty = true; this.refreshIfDue(cx); }
        }
      } catch (error) {
        console.log(`session-changes: stopped watching ${root}: ${error}`);
      }
    });
  }

  refreshIfDue(cx, force = false) {
    const context = this.context;
    if (!context || this.loading || !isShown() || (window()?.active === false && !force)) return;
    const now = Date.now();
    const due = force || (context.dirty && now - context.lastRefresh >= MIN_REFRESH_GAP_MS) || now - context.lastRefresh >= POLL_MS;
    if (due) this.refresh(cx);
  }

  refresh(cx) {
    const context = this.context, target = this.target;
    if (!target?.cwd) { this.error = null; cx.notify(); return; }
    context.dirty = false; context.lastRefresh = Date.now();
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const { on } = target;
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: target.cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) { this.files = []; this.repoRoot = null; this.error = target.source === "session" ? `${target.cwd} is no longer a git checkout` : "Not a git repository"; return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const hasHead = (await git(["rev-parse", "--verify", "-q", "HEAD"])).code === 0;
        let base = null, baseRef = null;
        if (hasHead && target.sessionOnly) {
          // Only what this session did: against the commit it found the checkout on, else just
          // its uncommitted work (records written before start commits were saved).
          base = await sessionStart(git, target.startHead);
          if (base) baseRef = "session start";
        } else if (hasHead) {
          for (const ref of BASE_REFS) {
            const found = await git(["merge-base", "HEAD", ref]);
            if (found.code === 0) { base = found.stdout.trim(); baseRef = ref; break; }
          }
        }
        const against = base ?? (hasHead ? "HEAD" : null);
        const [branch, status, names, numstat, committed] = await Promise.all([
          git(["branch", "--show-current"]),
          git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]),
          against ? git(["diff", against, "--name-status", "-z", "--no-renames"]) : null,
          against ? git(["diff", against, "--numstat", "-z", "--no-renames"]) : null,
          base ? git(["diff", base, "HEAD", "--name-only", "-z", "--no-renames"]) : null,
        ]);
        for (const result of [status, names, numstat, committed]) {
          if (result && result.code !== 0) throw new Error(result.stderr.trim());
        }
        const entries = status.stdout.split("\0").filter(entry => entry.length > 3);
        const uncommitted = new Map(entries.map(entry => [entry.slice(3), entry.slice(0, 2)]));
        const changedAgainstBase = names ? parseNameStatus(names.stdout) : new Map();
        const stats = numstat ? parseNumstat(numstat.stdout) : new Map();
        const committedPaths = new Set((committed?.stdout ?? "").split("\0").filter(Boolean));
        const paths = new Set(changedAgainstBase.keys());
        for (const [path, code] of uncommitted) if (code === "??" || !against) paths.add(path);
        const files = [...paths].sort().slice(0, MAX_FILES).map(path => {
          const code = uncommitted.get(path) ?? "", fresh = code === "??";
          const conflict = code.includes("U") || code === "AA" || code === "DD";
          const letter = changedAgainstBase.get(path) ?? (fresh ? "A" : "M");
          return {
            path, fresh, ...(stats.get(path) ?? { add: 0, del: 0, binary: false }),
            status: conflict ? "U" : letter === "D" ? "D" : letter === "A" ? "A" : "M",
            committed: committedPaths.has(path),
            uncommitted: uncommitted.has(path),
            mine: target.edited.has(path),
          };
        });
        if (!this.current(context)) return;
        this.repoRoot = root; this.base = base; this.baseRef = baseRef; this.against = against;
        this.branch = branch.stdout.trim() || "detached HEAD";
        this.files = files; this.limited = paths.size > MAX_FILES; this.error = null;
        if (this.open && !files.some(f => f.path === this.open)) { this.open = null; this.setLines([]); }
        const visible = this.visibleFiles();
        if (!this.open && !this.closed && visible.length) this.open = visible[0].path;
        if (this.open) {
          try { await this.load(this.open, context); }
          catch { if (this.current(context)) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
        }
      } catch (error) {
        if (this.current(context)) this.error = String(error);
      } finally {
        if (this.current(context)) this.loading = false;
        cx.notify();
      }
    });
  }

  async load(path, context) {
    const file = this.files.find(f => f.path === path), root = this.repoRoot, on = this.target?.on;
    if (!file || !root) return;
    let lines;
    if (file.fresh || !this.against) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", this.against, "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex(l => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    if (this.current(context) && this.open === path) this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line));
  }

  setLines(lines) {
    this.rows = diffRows(lines);
    this.longest = Math.max(0, ...this.rows.map(row => displayColumns(row.text)));
    this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map(row => row.number ?? 0))).length);
  }

  visibleFiles() {
    return this.mineOnly && this.target?.source === "session" ? this.files.filter(f => f.mine) : this.files;
  }

  pick(path, cx) {
    this.open = this.open === path ? null : path; this.setLines([]); this.note = null;
    this.closed = !this.open;
    const context = this.context;
    if (this.open) cx.spawn(async (cx) => {
      try { await this.load(path, context); }
      catch (e) { if (this.current(context) && this.open === path) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  chooseWorktree(root, cx) {
    if (this.target?.sessionId) localStorage.setItem(`pick:${this.target.sessionId}`, root);
    this.pickerOpen = false;
    this.retarget(cx);
  }

  toggleMineOnly(cx) {
    this.mineOnly = !this.mineOnly;
    localStorage.setItem("mineOnly", String(this.mineOnly));
    this.retarget(cx);
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 2; }

  diffRow({ kind, number, text }, t, size) {
    const height = rowHeight(size);
    if (kind === "@") return div().w_full().px(12).h(height).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    return h_flex().w_full().h(height).flex_none().gap(10).when(kind === "+", (e) => e.bg(t.ansi2 + "18")).when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(div().w(this.gutter(size)).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_1().min_w(0).truncate().child(text));
  }

  // Which checkout is shown, and the others the session worked in.
  sourceRow(t) {
    const target = this.target;
    if (!target) return null;
    if (target.source === "pane") {
      return h_flex().h(26).flex_none().px(14).gap(6).items_center().text_size(11).text_color(t.dim)
        .child(div().truncate().child(this.branch ? `${this.branch} · pane folder (not a Claude session)` : "Pane folder (not a Claude session)"));
    }
    const many = target.worktrees.length > 1;
    return h_flex().id("worktree").h(26).flex_none().px(14).gap(6).items_center().text_size(11)
      .when(many, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.pickerOpen = !this.pickerOpen; cx.notify(); }))
      .child(div().text_color(t.foreground).truncate().child(this.branch ?? "…"))
      .child(div().text_color(t.dim).truncate().child(`· ${baseName(target.root)}`))
      .when(many, el => el.child(div().text_color(t.dim).child(this.pickerOpen ? "▴" : `▾ ${target.worktrees.length}`)))
      .child(div().flex_1())
      .child(div().flex_none().text_color(t.dim).child(this.baseRef ? `vs ${this.baseRef}` : this.against ? "vs HEAD" : ""));
  }

  picker(t) {
    return v_flex().flex_none().px(6).pb(6).gap(2).border_b(1).border_color(t.border).children(this.target.worktrees.map((worktree, index) =>
      h_flex().id(`worktree-${index}`).h(26).px(8).gap(8).items_center().rounded(6).cursor_pointer().text_size(11.5)
        .when(worktree.root === this.target.root, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .on_click((_e, cx) => this.chooseWorktree(worktree.root, cx))
        .child(div().flex_1().min_w(0).truncate().child(baseName(worktree.root)))
        .child(div().text_color(t.dim).child(`${worktree.edited.length} edited`))
        .when(index === 0, el => el.child(div().text_color(t.accent).child("latest")))));
  }

  filterRow(t) {
    if (this.target?.source !== "session") return null;
    const mine = this.files.filter(f => f.mine).length;
    return h_flex().h(26).flex_none().px(14).gap(10).items_center().text_size(11).text_color(t.dim)
      .child(h_flex().id("mine-only").gap(5).items_center().cursor_pointer().on_click((_e, cx) => this.toggleMineOnly(cx))
        .child(div().size(10).rounded(2).border_1().border_color(this.mineOnly ? t.accent : t.input).when(this.mineOnly, el => el.bg(t.accent)))
        .child(div().text_color(this.mineOnly ? t.foreground : t.muted).child(`This session only (${mine})`)))
      .child(div().flex_1())
      .child(h_flex().gap(4).child(div().text_color(t.accent).child("●")).child("this session"))
      .child(h_flex().gap(4).child("✓").child("committed"));
  }

  fileRow(f, t) {
    const parts = f.path.split("/"), name = parts.pop();
    const committedOnly = f.committed && !f.uncommitted;
    return h_flex().id(`change-${f.path}`).h(28).flex_none().px(8).gap(6).items_center().rounded(7).cursor_pointer()
      .when(this.open === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pick(f.path, cx))
      .child(div().w(10).text_size(9).text_color(t.accent).child(f.mine ? "●" : ""))
      .child(div().w(12).text_size(11).text_color(f.status === "A" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : t.blocked).child(f.status))
      .child(h_flex().flex_1().min_w(0)
        .child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : ""))
        .child(div().max_w(260).min_w(0).truncate().text_color(committedOnly ? t.muted : t.foreground).child(name)))
      .when(committedOnly, e => e.child(div().text_size(11).text_color(t.dim).child("✓")))
      .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
      .when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)));
  }

  emptyText() {
    if (this.error) return this.error;
    if (!this.target?.cwd) return "No folder";
    if (this.loading && !this.files.length) return "Loading changes…";
    if (this.mineOnly && this.files.length) return "This session hasn't changed any of these files";
    return this.baseRef ? `No changes against ${this.baseRef}` : "No uncommitted changes";
  }

  render(cx) {
    const t = theme(), size = settings().font_size, files = this.visibleFiles();
    const add = files.reduce((n, f) => n + f.add, 0), del = files.reduce((n, f) => n + f.del, 0);
    const bare = props()?.bare === true;
    return v_flex().id("session-changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Session"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${files.length} files`))
        .child(div().flex_1()).child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`)))
      .child(this.sourceRow(t) ?? div())
      .when(this.pickerOpen && this.target?.worktrees.length > 1, el => el.child(this.picker(t)))
      .child(this.filterRow(t) ?? div())
      // overflow_y_scrollbar() wraps the list, so its flex sizing never reached the panel's layout.
      .child(div().flex_1().min_h(44).max_h(files.length * 28 + 12).relative().border_b(1).border_t(1).border_color(t.border)
        .child(v_flex().id("session-changes-list").absolute().inset_0().overflow_y_scroll().p(6).children(files.map(f => this.fileRow(f, t)))
          .when(!files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.emptyText()))))
        .child(Scrollbar.vertical("session-changes-list").absolute().inset_0()))
      .when(Boolean(this.limited), el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child(`Showing the first ${MAX_FILES.toLocaleString()} changed files`)))
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id("session-changes-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(300, this.longest * charWidth(size) + this.gutter(size) + 20)).h_full().child(v_virtual_list("session-changes-diff", this.rows.length, rowHeight(size), (i) => String(i),
            (range) => this.rows.slice(range.start, range.end).map((row) => this.diffRow(row, t, size))).size_full())))
        .child(Scrollbar.vertical("session-changes-diff").viewport_from_layout().absolute().inset_0())
        .when(!this.open && files.length > 0, (e) => e.child(div().absolute().top(6).px(12).text_size(11).text_color(t.dim).child("Select a file to view its changes"))))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)));
  }
}
