# herdr-usage

Shows each Claude Code session's context use and your plan usage in [Herdr](https://herdr.dev)'s bottom status bar, so you don't have to type `/context` or `/usage`:

```
ctx 20%   5h 73% ↻ 19:00   7d 26% ↻ Tue 01:00
```

- **ctx**: how full the context window is for the Claude session in the focused pane. It follows you as you switch agents, and hides on panes that aren't Claude Code.
- **5h / 7d**: plan usage for the 5-hour and weekly windows, with when each resets. Claude Code only reports these on subscription plans, after a session's first reply.

The percentages turn yellow at 50% and red at 80%. It reads local files only: no API calls, and nothing is added to the model's context.

It also adds a **Session** panel beside Herdr's Files and Changes that shows the changes of the git checkout the focused Claude session is working in (its worktree, not the folder its terminal started in), with the files that session changed marked. See [Session panel](#session-panel).

## Session panel

Herdr's Files and Changes panels follow the focused terminal's folder, which for a Claude session is where `claude` started, so a session working in a worktree shows the main checkout there. The **Session** panel follows the session instead:

- It shows the git checkout the focused Claude session works in now: where it `cd`'d (also when Claude Code undoes the `cd` after the command, as it does outside its working folders), entered with `EnterWorktree` / `--worktree`, or last edited a file. When the session worked in several, the row under the title lists them (newest first) to pick from.
- It lists the branch's changes since it left `origin/main` (falling back to `origin/master`, `main`, `master`), committed or not, plus untracked files. Files that are fully committed show ✓.
- **●** marks files this session changed: with Edit/Write, or with a Bash command (`sed -i`, a generator, a migration), found by comparing `git status` before and after the command, in the session's checkout and in up to 4 others the command names (`cd ../wt && ...`, `$W/file`, a path in a script). A command that fails counts too. Git commands that bring in other work (merge, rebase, pull, checkout, reset, stash, ...) mark nothing. "This session only" hides the rest.
- On a pane that isn't a Claude session it falls back to the pane's folder, like Changes. It has no commit box: commits go through the session.

Open it with **Session** in the bottom bar, or "Session changes" in the command palette. To give it a key, add a line like this to the `global` section of `~/.config/herdr-app/keys.json`:

```json
"cmd-shift-g": "workspace-status-usage.toggle-session",
```

Any edit to `keys.json` makes the whole file yours: Herdr then stops adding its new default shortcuts to it on updates.

Cost: each Bash call runs `git status` twice in the session's checkout and in each other checkout the command names (about 0.1 to 0.3 s each in a large repo); Edit and Write add two quick git lookups.

## How it works

Two pieces, one on each side:

1. **Claude Code mod** (this plugin, `hooks/register.ts`). When a session starts, and whenever its context fill or plan usage moves, it writes `~/.cache/claude-statusline/<session_id>.json` with the figures and the `claude` process id. It moves the file on `/clear`, removes it when the session ends, and deletes files older than 7 days. It draws nothing, so Claude Code keeps no empty status line row.
2. **Herdr mod** (`herdr/workspace-status-usage`). A copy of Herdr's own `workspace-status` bar with the figures added. For the focused pane it asks herdr-core (`hc get <terminal>`) for the foreground process id and shows the context % of the session file with that `claude_pid`. Plan usage comes from the newest file that has it. It checks focus every second (in memory) and the files every 20 seconds, and only redraws when something changed.

For the Session panel, the same Claude Code mod (`hooks/session-changes.ts`) writes `~/.cache/claude-session-changes/<session_id>.json` with the `claude` process id and, per checkout the session worked in, the files it changed. It removes the file when the session ends and deletes files older than 7 days. The Herdr mod `herdr/session-changes` (based on Herdr's `changes` mod) matches the focused pane's process to that file.

## Install

Needs Claude Code 2.1.287 or later (mods) and Herdr.

**Claude Code side**, from a clone of this repository:

```sh
claude plugin marketplace add /path/to/herdr-usage-plugin
claude plugin install herdr-usage@herdr-usage-local
```

Sessions started after that load it.

**Herdr side**: link the mod into Herdr's mods folder, install the layout sync, and switch Herdr to its layout:

```sh
ln -s /path/to/herdr-usage-plugin/herdr/workspace-status-usage ~/.config/herdr-app/mods/workspace-status-usage
ln -s /path/to/herdr-usage-plugin/herdr/session-changes ~/.config/herdr-app/mods/session-changes
sh /path/to/herdr-usage-plugin/herdr/layout-sync/install.sh
herdr-app do layout.switch '{"name":"main-usage"}'
```

Herdr doesn't notice edits to a mod through these links: after changing a mod here, switch layouts away and back (`herdr-app do layout.switch --name main`, then `--name main-usage`) to load the new code.

Herdr keeps theme picks and sizes per layout, so `main-usage` starts with the default theme. Pick your theme again after switching (Settings › Look, or `herdr-app do app.theme '{"name":"<theme>"}'` once for the dark half and once for the light half).

Herdr's shipped `main` layout has no status row (since 0.1.19), and Herdr restores it on every update, while a copy of it never gets Herdr's updates. So the bar lives in a layout that is rebuilt instead of copied: `herdr/layout-sync/build_layout.py` reads the shipped `layouts/main.json`, puts the bar (28px) in place of its empty 8px `work-bottom` strip, adds the Session block to the right-hand `panel-body` stack, and writes `layouts/main-usage.json`. A launchd job (`local.herdr-usage.layout-sync`) runs it at login and whenever `main.json` changes, so Herdr's layout updates arrive with the bar still in place. It uses no CPU between runs, writes only `main-usage.json`, keeps the previous one as `main-usage.json.prev`, and rolls back if Herdr reports an error for the new one. Log: `~/Library/Logs/herdr-usage-layout-sync.log`.

If a Herdr update moves the `panel-body` stack, the layout is still rebuilt with the bar, without the Session panel, and the bar warns the same way (fix `PANEL_STACK_ID` / `add_session_panel()`). If a Herdr update removes or changes the `work-bottom` strip, the script leaves `main-usage.json` as it was, the bar shows **⚠ layout not updated** (click it for the reason), and Herdr shows a warning once. Adjust `SPACER_ID` / `build()` in the script for the new layout, then run it.

To undo: `herdr-app do layout.switch '{"name":"main"}'` and `sh herdr/layout-sync/uninstall.sh`.

## License

Apache License 2.0, see `LICENSE`. `herdr/workspace-status-usage/main.js` is based on the `workspace-status` mod that ships with Herdr (Apache License 2.0); it was changed to read the session files and show context and plan usage. `herdr/session-changes/main.js` is based on Herdr's `changes` mod (Apache License 2.0); it was changed to follow the Claude session's checkout, compare against `origin/main` and mark the session's files.

## Tests

```sh
claude plugin test .                                        # the Claude Code mod's pure pieces
python3 -m unittest herdr/layout-sync/test_build_layout.py  # the layout builder
```
