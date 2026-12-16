# VClaude

VClaude is a small overlay for Windows 11. It shows your live [Claude Code](https://code.claude.com) sessions and your usage limits. It stays on top of your other windows, so you can see what each session does while you work.

![VClaude overlay](docs/screenshots/overlay.png)

## What it shows

- One row for each live session, with the name you gave the session (or the project folder name), the state and the current tool.
- The states are Waiting, Error, Running, Thinking, Idle and Done. Each state has its own colour, icon and word.
- A session that waits for your permission moves to the top of the list, with a timer for how long it has waited.
- Subagents get a thin row under their session with the agent type, state and tool. Up to 3 show per session, then "+N more".
- MCP tool calls show as `server › tool`, for example `github › create_pull_request`.
- The context bar shows how full the context window is. The red mark on it is the auto-compact point.
- The 5-hour and 7-day usage limits show with their reset times. The white tick on each bar marks how much of that window's time has passed, so a fill past the tick means you use the limit faster than the clock. Bars turn amber at 60% and red at 85%.

## Window controls

| Control | What it does |
|---|---|
| Drag the header | Moves the window. VClaude saves the position. |
| Pin | Keeps the window on top of other windows. |
| Click-through (`Ctrl+Alt+V`) | Clicks go through the window to the app below. The window dims. Press `Ctrl+Alt+V` again to turn it off. |
| Collapse | Makes the window a small pill. Hover over the pill to open the list again. |
| Tray icon | Show or hide, pin, click-through, start with Windows, quit. |

| Pill | Click-through |
|---|---|
| ![Pill](docs/screenshots/pill.png) | ![Click-through](docs/screenshots/click-through.png) |

## Requirements

- Windows 11. Windows 10 is not tested.
- [Node.js](https://nodejs.org) 20 or later. The hook script uses Node.
- Claude Code.
- For the usage limits: a Claude Pro or Max plan. Claude Code gives the limit data only for these plans.

## Install

1. Clone this repository. Keep the folder in a fixed place, because the hooks run the script in `hooks/`.
   ```
   git clone https://github.com/cpeakdot/VClaude.git
   cd VClaude
   npm install
   ```
2. Start the app:
   ```
   npm start
   ```
   Or build the installer and install it:
   ```
   npm run dist
   ```
   The installer is `dist\VClaude Setup <version>.exe`.
3. Connect Claude Code to VClaude. See the next 2 sections.

> Run `npm` commands in PowerShell or cmd. Some npm scripts fail in Git Bash.

## Connect Claude Code: hooks

On each event, Claude Code runs the VClaude hook script, which writes one small state file per session to `%USERPROFILE%\.claude\vclaude\state\`.

Back up `%USERPROFILE%\.claude\settings.json`, then add the entries below. If the file already has a `hooks` section, put the VClaude entries next to your own hooks. Change both paths to the ones on your computer:

```json
{
  "hooks": {
    "SessionStart":       [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "UserPromptSubmit":   [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "PreToolUse":         [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "PostToolUse":        [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "PostToolUseFailure": [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "PostToolBatch":      [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "PermissionRequest":  [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "PermissionDenied":   [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "Notification":       [{ "matcher": "permission_prompt", "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "SubagentStart":      [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "SubagentStop":       [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "Stop":               [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "StopFailure":        [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }],
    "SessionEnd":         [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/path/to/VClaude/hooks/vclaude-hook.js\"", "timeout": 5 }] }]
  }
}
```

The hook script prints nothing and always exits with code 0, so a failure in it does not stop your Claude session.

## Connect Claude Code: status line

The context bar, the cost and the usage limits come from the Claude Code status line. The status line command gets a JSON object on its input. VClaude needs one copy of that JSON for each session, in `%USERPROFILE%\.claude\vclaude\status\<session_id>.json`.

If you already have a status line script in bash, add these lines after the line that reads the input into `$input`. The lines need [jq](https://jqlang.org). They do not change what your status line prints.

```bash
# VClaude: keep a copy of the input for each session
vc_id=$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null)
case "$vc_id" in
  ""|*[!A-Za-z0-9_-]*) ;;
  *) vc_dir=~/.claude/vclaude/status
     mkdir -p "$vc_dir" 2>/dev/null &&
       printf '%s' "$input" > "$vc_dir/$vc_id.json.$$.tmp" 2>/dev/null &&
       for _ in 1 2 3 4 5; do
         mv -f "$vc_dir/$vc_id.json.$$.tmp" "$vc_dir/$vc_id.json" 2>/dev/null && break
         sleep 0.02
       done
     rm -f "$vc_dir/$vc_id.json.$$.tmp" 2>/dev/null ;;
esac
```

Without the status line, VClaude still shows the sessions and their states. The context bar and the limit bars stay empty.

## Demo mode

Demo mode shows fake sessions and does not read or write any file in `%USERPROFILE%\.claude`. You can use it to try VClaude before you set up the hooks. The screenshots on this page come from it.

```
npm run demo
```

The installed app also accepts the flag: `VClaude.exe --demo`.

## How it works

```
Claude Code hooks  ──►  hooks/vclaude-hook.js  ──►  .claude/vclaude/state/<session>.json  ─┐
Claude Code status line  ──►  .claude/vclaude/status/<session>.json  ───────────────────────┼─►  VClaude (Electron)
Claude Code  ──►  .claude/sessions/<pid>.json  (live sessions) ─────────────────────────────┘
```

- VClaude watches the 3 folders and updates the window when a file changes. It also checks every 5 seconds.
- A session is live while its Claude Code process runs.
- All data stays on your computer. VClaude makes no network calls.
- VClaude writes a log file to `%APPDATA%\VClaude\logs\main.log`.

## Known limits

- Claude Code fires no hook when you approve a permission, so the row stays "Waiting" until the tool finishes.
- If you deny a permission dialog, the row can show "Running" until the current batch of tool calls ends.
- VClaude reads Claude Code's own session files in `.claude/sessions/`. They are not a documented API, so a new Claude Code version can change them.
- The installer is not signed. Windows SmartScreen can warn on the first start: click **More info**, then **Run anyway**.

## License

VClaude is free software under the [GNU General Public License v3.0 or later](LICENSE). You can use, change and share it. If you share VClaude or a changed version, you must share its source code under the same license.
