# cmux-win

English | [简体中文](README.zh-CN.md)

A Windows workspace for local, WSL and SSH terminals, Git worktrees and coding agents. The installer pairs Tauri 2 and WebView2 with a Rust ConPTY helper. Closing the window leaves the Python workspace service and its terminals running.

## Work on Windows

Open a folder from Explorer, choose a WSL distribution, connect to an SSH host or start a task from the home screen. Use `Ctrl+K` for commands and `cmux doctor` or **诊断** for environment checks. The WebView2 desktop window can minimize to the tray and register `Ctrl+Alt+M` for the current session. Use `cmux resources` to inspect the server and terminal counts.

- The [file panel](docs/workspace-files.md) transfers individual files up to 32 MiB across local, WSL and SSH roots. Drop files, paste screenshots, or view and edit text.
- [Parallel tasks](docs/workspace-tasks.md) use separate local Git worktrees, branches, terminals and ports, up to eight per batch. Inspect diffs, query PRs with gh, return review notes to the selected agent, or opt into starting a trusted service and verifying its page.
- Explicit loopback addresses in terminal output become preview buttons. The [browser panel](docs/browser.md) shows the same page as the agent, with manual takeover and resume. Verify actual behavior after the page loads.

## Runtime

| Component | Implementation | Compatibility |
|---|---|---|
| Desktop | Tauri 2 with native frame, notifications, tray and global shortcut | Set `CMUX_WIN_WINDOW=webview` for pywebview or `edge` for Edge |
| Terminal | Rust ConPTY helper per terminal with TypeScript and xterm.js | Set `CMUX_WIN_PTY=winpty` to use pywinpty |
| UI | TypeScript workspace layout, transport, onboarding and diagnostics. React task panel | File, browser and some workspace controls still use JavaScript |
| Service | Python for HTTP, WebSocket, SSH forwarding, tasks and Playwright | Existing CLI and service endpoints remain available |
| Storage | JSON workspaces and tasks, optional encrypted scrollback in SQLite | Reads legacy inline history. Back up the data directory before downgrading |

See the [runtime guide](docs/runtime.md) for build, testing and rollback instructions.

## Features

- **Workspace tree**: workspaces → split panes → tabs, with draggable split ratios
- **SSH workspaces** use OpenSSH, per-tab server profiles and optional tmux sessions that survive a disconnect.
- **Remote Codex**: launches `codex --remote ws://127.0.0.1:<proxy_port>` through a local loopback proxy to a remote `codex app-server` WebSocket endpoint; supports your existing remote auth, skills and environment
- **Local terminals**: PowerShell, CMD, Git Bash, WSL (auto-detected; selectable in Settings)
- **Custom command workspaces**: start an independent workspace running a single command in the selected local shell
- **Workspace templates**: `templates.json` defines nested split layouts, tabs, terminal types, remote directories and initial commands; save the current workspace as a template from the command palette
- **Notifications**: Codex OSC 7501 state tracking plus generic OSC 9 / 99 / 777 terminal notifications; `POST /api/notify` and `cmux-win cli notify` for scripts/hooks; notification center, unread badges and browser notifications
- [Browser automation](docs/browser.md) gives each `cmux browser open` page an isolated context. Use `snapshot`, `click`, `fill`, `eval` and `screenshot` on the same surface across commands. Add `--profile ID` for a forwarded remote page.
- **Built-in browser**: right-side browser panel; `localhost:<port>` on the remote host is forwarded over a raw TCP tunnel and rendered inline, with refresh and open-in-system-browser
- **File upload**: drag files into the window or use the upload button to push local files to the remote upload directory; the remote path is inserted into the active terminal
- **UI**: light/dark themes, command palette (`Ctrl+K`), collapsible sidebar, custom dialogs, frameless window with draggable title area and window controls
- **Persistence**: restore the active workspace, layout, notifications and each Codex tab’s own session from `state.json`. Templates are stored separately in `templates.json`.
- **Automation**: HTTP/WS API and `cmux-win cli` commands

## Windows installer

See the [Windows x64 guide](docs/delivery.md) for installation, migration, updates and rollback. When a stable build is available, get the installer from [Releases](https://github.com/kuun993/cmux-win/releases). In a new terminal run `cmux-win --version` and `cmux status`. Signed updates are opt-in via `cmux-win update enable`.

## Requirements for running from source

- Windows 10/11 and Node.js 24 to build the UI
- Python 3.11+ with:
  ```bash
  python -m pip install aiohttp pywinpty pywebview
  ```
  `pywebview` is optional; if unavailable the launcher falls back to an Edge app window.
- Node.js + `@openai/codex` for remote Codex workspaces. Use a CLI that supports `--remote-auth-token-env` for both new and resumed sessions (tested with 0.178.0).
- Optional: Git Bash (for the `gitbash` shell profile) and WSL (for the `wsl` profile)
- Optional remote side:
  - A remote Linux host with `codex app-server` listening on a WebSocket port, reachable through an HTTP/WS reverse proxy
  - `remote/remotefiles.py` running on the remote host for file upload and port tunneling

## Quick start

A source checkout uses the compatibility window and PTY until you build the two Rust executables. Remote configuration is optional for local work.

```bash
git clone https://github.com/kuun993/cmux-win.git
cd cmux-win
python -m pip install aiohttp pywinpty pywebview
npm ci --ignore-scripts
npm run build
python launch.py
```

`launch.py` starts the background server if needed and opens the desktop window. To stop the server:

```bash
python launch.py stop
```

`static/vendor/` ships the `xterm.js` browser assets. `npm install` is only needed if you want to regenerate them from `package.json`.

## Configuration

Copy `config.example.json` to `config.json` (ignored by git) and edit:

| Key | Description |
|---|---|
| `port` | Local HTTP/WebSocket server port (default `18791`) |
| `proxy_port` | Local loopback WebSocket proxy port for `codex --remote` (default `18790`) |
| `remote_host` | Remote host or domain of the reverse proxy |
| `remote_port` | Remote HTTP/WS reverse proxy port (e.g. `8123`) |
| `remote_ingress_host` | `Host` header used for the Codex app-server WebSocket route (e.g. `codex.example.com`) |
| `token_file` | Local file containing the WebSocket bearer token (no trailing newline) |
| `default_remote_cwd` | Default remote working directory for new Codex workspaces |
| `shell` | Legacy shell field (kept for compatibility) |
| `shell_profile` | Default local shell: `powershell`, `cmd`, `gitbash`, or `wsl` |
| `files_host` | `Host` header for the remote file/tunnel service (e.g. `files.example.com`) |
| `upload_dir` | Remote directory for uploaded files |
| `restore_sessions` | Restore workspaces/terminals on server restart |
| `restore_history` | Opt into user-bound Windows DPAPI encryption of up to 32,768 characters of passive scrollback per tab |

Settings can also be edited live from the **Settings** dialog in the app. Changes are written back to `config.json`; port changes require a restart (the dialog offers "Save and restart").

## SSH and server profiles

Use **管理服务器** in the sidebar to add a server. Selecting a server sets the default for new tabs. Existing tabs, uploads, previews and saved layouts stay bound to their original server. Close its tabs before changing a connection target. The top-level configuration remains the `default` profile for existing installations.

For SSH, install the OpenSSH client on Windows and verify the host key using `ssh devbox` first. An SSH config alias can provide the user, port, key and jump host. A minimal example in `config.json` is

```json
{
  "active_profile": "dev",
  "profiles": [
    {"id": "dev", "name": "Development", "ssh_target": "devbox", "tmux": true}
  ]
}
```

- Opt into `integration: true` to update `~/.local/share/cmux-win/bin/cmux` on SSH login. The helper adjusts PATH for that session only, needs no sudo and leaves login scripts alone. Try `cmux notify "Build complete"` or `cmux browser open http://localhost:5173/demo` for a preview hint. Multiplexers may filter OSC notifications. Install tmux or Python 3 separately as needed.
- Leave the working directory empty for the SSH home directory. With tmux installed on the remote Unix host, each tab gets a separate session. Closing a tab detaches it. Use `exit` inside the shell to end it, or `tmux ls` on the host to find detached sessions. New tabs from a template always get new sessions.
- On SSH exit code 255 the app retries after 1, 2, 4, 8 and 16 seconds. Plain SSH starts a fresh shell. Login or host-key failures can also return 255. Correct those first, then retry manually. Codex can resume a recorded thread if its upstream WebSocket drops unexpectedly and the CLI exits.
- SSH preview uses `ssh -W` with noninteractive authentication and requires forwarding on the remote host. For the legacy upload button, set `remote_host`, `files_host` and a separate `token_file` path. The file service then handles previews too.
- A named Codex profile uses its own `remote_host`, `remote_port` (443), `remote_ingress_host` and `token_file`. TLS defaults to enabled for named servers. Set `tls` to `true` on the legacy default to enable WSS, HTTPS and TLS tunnels. The certificate must match `remote_host`. Keep plaintext routes on a trusted local transport.

```bash
python launch.py cli profiles
python launch.py cli profiles dev
python launch.py cli new ssh dev /work
python launch.py cli new codex /work --profile default
```

The workspace, tab, split, template and port-forward endpoints accept `profile_id`. For uploads use the same query parameter. Select a server with `POST /api/profiles/select` and a JSON body such as `{"profile_id":"dev"}`.

## Remote Codex setup

1. **Start the Codex app-server** on the remote host:

   ```bash
   codex app-server --listen ws://0.0.0.0:18790 \
     --ws-auth capability-token \
     --ws-token-file ~/.codex/ws-token
   ```

   Put a random token in `~/.codex/ws-token` with no trailing newline, and copy it to the local `token_file`.

2. **Expose WebSocket over your reverse proxy** (Traefik, Nginx, Caddy, etc.) on `remote_host:remote_port`, matching `remote_ingress_host`, forwarding to the app-server port. The local proxy rewrites `Host` and injects `Authorization: Bearer <token>`.

3. **Optional: file upload and port tunneling** — run `remote/remotefiles.py` on the remote host as the user that owns the workspace:

   ```bash
   CMUX_FILES_TOKEN_FILE=~/.codex/ws-token \
   CMUX_FILES_ROOTS=/home,/tmp,/apps,/workspace \
   python3 remote/remotefiles.py
   ```

   It listens on `0.0.0.0:18793` by default (override with `CMUX_FILES_HOST` / `CMUX_FILES_PORT`) and requires the same bearer token. Reverse-proxy it on `files_host`. Endpoints: `PUT /upload?path=...`, `GET /download?path=...`, `GET /tunnel?port=...`, `GET /health`.

## Templates

`templates.json` defines reusable workspace layouts. `{remote_cwd}` is replaced with the remote directory typed in the sidebar.

```json
{
  "templates": [
    {
      "id": "codex-shell",
      "name": "Codex + terminal",
      "description": "Remote Codex on the left, local terminal on the right",
      "icon": "zap",
      "layout": {
        "type": "split",
        "dir": "row",
        "ratio": 0.5,
        "a": {
          "type": "leaf",
          "tabs": [{ "kind": "codex", "remote_cwd": "{remote_cwd}", "title": "Codex · {remote_cwd}" }],
          "active": 0
        },
        "b": {
          "type": "leaf",
          "tabs": [{ "kind": "shell", "title": "PowerShell" }],
          "active": 0
        }
      }
    }
  ]
}
```

Tab `kind` values: `codex`, `shell`, `custom` (`command`). Optional fields: `remote_cwd`, `command`, `title`, `shell_profile`, `active`.

Save the current workspace layout as a template from the command palette (`Ctrl+K` → **Save current workspace as template…**).

## CLI

```bash
cmux-win cli status
cmux-win cli list
cmux-win cli new codex /workspace
cmux-win cli new shell
cmux-win cli new cmd "git status"
cmux-win cli tab <workspace_id> <pane_id> codex /workspace
cmux-win cli split <workspace_id> <pane_id> row
cmux-win cli notify "Build finished" "All tests passed"
cmux-win cli send <terminal_id> "Write-Output hi\r"
cmux-win cli read <terminal_id> 8192
cmux-win cli close <workspace_id>
```

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+K` | Command palette |
| `Ctrl+Shift+T` | New remote Codex workspace |
| `Ctrl+Shift+D` | Split right |
| `Ctrl+Shift+E` | Split down |
| `Ctrl+Shift+W` | Close current tab |
| `Ctrl+Shift+B` | Toggle sidebar |
| `Alt+1..9` | Switch workspace |
| `Ctrl+` / `Ctrl-` | Terminal font size |

## Session restore

If a snapshot is unreadable, the service tries the previous valid `state.backup` and reports recovery in Diagnostics. Only optional scrollback uses DPAPI. Task prompts, commands, notifications, paths and layouts remain local metadata. Keep credentials out of those fields. Restored task and service terminals require manual confirmation.

When `restore_sessions` is enabled, the local proxy correlates successful Codex requests with their originating tab. The CLI sends a temporary per-process identifier to the proxy. Only the configured server token goes upstream. Neither value is saved in workspace state.

- Codex tabs resume their saved thread IDs, even in the same directory. A new tab with no turns reopens empty. Older state files without an ID open the session picker. An ID must still exist on the configured remote.
- Restored custom commands stay paused. Select **查看并运行** to inspect the command, then **运行命令** to run it once. Explicitly creating a workspace from a template still runs its commands.
- If a terminal fails to launch during restore, the tab stays available for retry. The API accepts `POST /api/terminals/{tid}/start` for a paused or failed tab. Starting it twice returns HTTP 409. Use POST for restart as well.
- If a template fails to launch, cmux-win closes the terminals it started for that template. This cannot undo side effects of commands that already ran.

## Tests

Run `python -m unittest discover -s tests -v` with Python 3.11+ and `aiohttp`. On Windows, also install `pywinpty`. No Codex account or remote service is needed.

## Pull requests

### Naming conventions

Use the same type for the branch and PR title. Pick the main purpose of the change, such as `feat` for a feature, `fix` for a bug fix, `docs` for documentation, `test` for tests, `ci` for automation, `refactor` for internal restructuring or `chore` for maintenance.

| Item | Format | Example |
|---|---|---|
| Branch | `<type>/<short-description>` using lowercase words and hyphens | `ci/required-pr-checks` |
| PR title | `<type>: <action and outcome>` | `ci: check regressions and Windows PTY on pull requests` |
| Commit subject | `<type>: <summary of this commit>` | `docs: explain pull request conventions` |

These are contributor conventions. CI does not validate names. In the [PR description](.github/pull_request_template.md), explain the problem and the change, give verification steps and results, and flag risks or untested platforms.

### Merge requirements

Branch from the latest `main` and open a PR targeting `main`. The [branch ruleset](https://github.com/kuun993/cmux-win/rules/30098873) blocks direct pushes. Resolve all review conversations before merging. No approving review is required.

If `main` advances, update the PR branch and wait for both [GitHub Actions checks](.github/workflows/pr-checks.yml) to pass on the latest revision. These checks also run on documentation-only changes.

- **cmux-win regression** checks the merge diff, Python compilation, JavaScript syntax and JSON files, then runs the regression suite on Linux, including real Chromium browser actions.
- **cmux-win Windows PTY** checks CMD with both Rust ConPTY and pywinpty, as well as Windows DPAPI. This test is skipped outside Windows.

Keep these job names in sync with the required checks in the `main` ruleset. A workflow alone does not prevent merging.

An additional [Windows installer check](.github/workflows/windows-delivery.yml) installs a preview package on a clean Windows x64 runner, exercises the CLI, browser and service restart, and checks data preservation after uninstall. It also tests WebView2, tray integration, 20 separate Git worktrees with CMD and an upgrade and rollback fixture. Only protected version tags can trigger the separate signing and release job.

## Known limitations

- Local shells start new processes after a server restart. There is no generic remote PTY daemon yet.
- A Windows client talking to a Linux remote app-server shows `failed to refresh skills: ... AbsolutePathBuf deserialized without a base path`; this is an upstream Codex remote cross-OS path decoding issue affecting the skills list only. Chat and command execution are unaffected.
- If framing is blocked by `X-Frame-Options` or CSP, switch from quick preview to the automation panel or an external browser.

## License

This project is licensed under **GPL-3.0-or-later**. Bundled third-party component: `xterm.js` and its addons in `static/vendor/` are MIT-licensed.
