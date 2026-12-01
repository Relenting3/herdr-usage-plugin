# herdr-usage

Shows each Claude Code session's context use and your plan usage in [Herdr](https://herdr.dev)'s bottom status bar, so you don't have to type `/context` or `/usage`:

```
ctx 20%   5h 73% ↻ 19:00   7d 26% ↻ Tue 01:00
```

- **ctx**: how full the context window is for the Claude session in the focused pane. It follows you as you switch agents, and hides on panes that aren't Claude Code.
- **5h / 7d**: plan usage for the 5-hour and weekly windows, with when each resets. Claude Code only reports these on subscription plans, after a session's first reply.

The percentages turn yellow at 50% and red at 80%. It reads local files only: no API calls, and nothing is added to the model's context.

## How it works

Two pieces, one on each side:

1. **Claude Code mod** (this plugin, `hooks/register.ts`). When a session starts, and whenever its context fill or plan usage moves, it writes `~/.cache/claude-statusline/<session_id>.json` with the figures and the `claude` process id. It moves the file on `/clear`, removes it when the session ends, and deletes files older than 7 days. It draws nothing, so Claude Code keeps no empty status line row.
2. **Herdr mod** (`herdr/workspace-status-usage`). A copy of Herdr's own `workspace-status` bar with the figures added. For the focused pane it asks herdr-core (`hc get <terminal>`) for the foreground process id and shows the context % of the session file with that `claude_pid`. Plan usage comes from the newest file that has it. It checks focus every second (in memory) and the files every 20 seconds, and only redraws when something changed.

## Install

Needs Claude Code 2.1.287 or later (mods) and Herdr.

**Claude Code side**, from a clone of this repository:

```sh
claude plugin marketplace add /path/to/herdr-usage-plugin
claude plugin install herdr-usage@herdr-usage-local
```

Sessions started after that load it.

**Herdr side**: link the mod into Herdr's mods folder and point the `main` layout's bottom bar at it:

```sh
ln -s /path/to/herdr-usage-plugin/herdr/workspace-status-usage ~/.config/herdr-app/mods/workspace-status-usage
```

Then, in `~/.config/herdr-app/layouts/main.json`, change the `status` block's content from `"mod": "workspace-status"` to `"mod": "workspace-status-usage"`. Herdr applies it at once. To undo, change it back.

## License

Apache License 2.0, see `LICENSE`. `herdr/workspace-status-usage/main.js` is based on the `workspace-status` mod that ships with Herdr (Apache License 2.0); it was changed to read the session files and show context and plan usage.
