# cmux-win

English | [Simplified Chinese](README.zh-CN.md)

A Windows workspace for local, WSL, SSH and Jupyter terminals, Git worktrees and coding agents. The installer pairs Tauri 2 and WebView2 with a Rust ConPTY helper. Closing the window leaves the Rust workspace service and its terminals running.

## Work on Windows

Open a folder from Explorer, choose a WSL distribution, connect to an SSH host or start a task from the home screen. Use `Ctrl+K` for commands and `cmux doctor` or **Diagnostics** for environment checks. The WebView2 desktop window can minimize to the tray and register `Ctrl+Alt+M` for the current session. Use `cmux resources` to inspect the server and terminal counts.

- The [file panel](docs/workspace-files.md) transfers individual files up to 32 MiB across local, WSL and SSH roots. Drop files, paste screenshots, or view and edit text.
- **Tasks**, below Workspaces, lists development tasks, single agents and teams together. Click **+ → Session tasks** to run one agent or a team. Each team has one sidebar entry for its coordinator. Open **Progress** to see rounds, assignments, and where each worker runs. After a completed or partial result, use **Ask only** for a direct reply or **Continue team** to dispatch more work in the same task. You can restrict the new rounds to one worker. Each continuation has the original round limit and may incur additional charges. Files are not synchronized between machines. Switch tasks without stopping them. A conversation can belong to only one active task at a time. Session task records stay in memory until cleared or the service restarts.
- **Session team** uses one coordinator and 1–4 workers. Choose a location for each member first. On the local machine, select a detected CLI (Codex, Kimi Code, Claude Code or Gemini CLI). A configured remote server uses Codex automatically and requires the local Codex CLI. Start a new session or select an idle workspace tab for that CLI and location. For either option, choose or enter a local folder, or enter an absolute path on the selected server (for example, `/apps/project` or `D:\Projects\app`). Known remote paths come from that server's default directory and open tabs. Existing sessions prefill their reported directory when available. You can change it for this run. Some CLIs require the original project folder to resume. Team messages go into the original conversation. Keep those tabs open and avoid typing into them while the team runs. Local tabs need agent hooks to report their session IDs. Detection checks availability only. Sign in to each CLI first. The coordinator reviews each round and can request changes, switch workers or finish early. The default limit is three rounds. You can change it to 1–8 under Advanced settings. Autonomous mode requires consent for automatic transfers across machines or remote profiles. Review mode lets you edit each handoff. Kimi batch mode requires separate consent for automatic tool use. Prompts appear in its command line. Keep secrets out of prompts. CLI calls may incur charges. Use separate worktrees for concurrent edits.
- [Parallel tasks](docs/workspace-tasks.md) use separate local Git worktrees, branches, terminals and ports, up to eight per batch. Inspect diffs, query PRs with gh, return review notes to the selected agent, or opt into starting a trusted service and verifying its page.
- Local, SSH and remote Codex tabs show preview buttons for loopback addresses in terminal output. The [browser panel](docs/browser.md) shows the same page as the agent, with manual takeover and resume. Verify actual behavior after the page loads.

To switch to English, click the gear icon in the lower-left corner, find **Language**, select **English** and click **Save settings**. The language setting applies only to this client. Switching languages keeps terminals running and preserves commands, names and user content. Terminal output and some service messages stay in their original language.

### Reading terminal history

Open **Settings → Terminal renderer** to choose xterm.js (the default) or Windows Terminal. The choice applies to local, SSH, Jupyter and remote Codex tabs. Switching renderers reconnects the view to the running shell.

- New and resumed Remote Codex sessions use `--no-alt-screen`. Scroll with the mouse wheel to read the output Codex prints into the terminal. Restart the Codex process to apply this change to an existing tab.
- When you reach the top of a Remote Codex terminal, scroll up again or select **Conversation** on the tab bar. This read-only view loads saved questions and replies from the current remote thread in pages of six turns. Scroll up for earlier messages. Press `Esc` to return to the terminal. Keep the session connected. If the server does not implement `thread/turns/list`, cmux-win tries `thread/read` for the whole thread (8 MiB response limit). For tool output or unavailable history, try the Codex transcript with `Ctrl+T`, `PageUp` and `Q`.
- Scroll up to read earlier output. If a program captures the mouse in the normal buffer, hold `Shift` and scroll up, then release `Shift` to continue reading. On the alternate screen, the program controls scrolling.
- In xterm.js, resizing a pane or switching workspaces tries to keep the same text at the top, even when long lines wrap differently.
- If Windows Terminal and xterm.js report different history lengths, xterm.js displays the history and selection together until you return to the bottom.
- The workbench suppresses the browser's default right-click menu. Select text and press `Ctrl+C` to copy. Use `Ctrl+Shift+V` to paste in local or remote terminals.

## Runtime

| Component | Implementation | Compatibility |
|---|---|---|
| Desktop | Tauri 2 with native frame, notifications, tray and global shortcut | Edge opens the workspace if the desktop host is unavailable. Set `CMUX_WIN_WINDOW=edge` to select Edge directly |
| Terminal | Rust ConPTY helper for local processes, WebSockets for Jupyter, xterm.js and an optional [Windows Terminal renderer](native/desktop/README.md) | Build `native/pty` with the service when running from source |
| UI | TypeScript workspace layout, transport, onboarding and diagnostics. React task panel | File, browser and some workspace controls still use JavaScript |
| Service | Rust CLI, HTTP and WebSocket APIs, SSH forwarding, Jupyter connections and Codex proxy | Existing profiles, layouts and CLI entry points remain available |
| Worker | TypeScript handles tasks, file operations and browser automation on demand | The Windows package bundles Node.js 24 and `playwright-core` |
| Storage | JSON workspaces and tasks, optional encrypted scrollback in SQLite | Reads legacy inline history. Back up the data directory before downgrading |

See the [runtime guide](docs/runtime.md) for build, testing and rollback instructions.

## Features

- **Workspace tree**: workspaces → split panes → tabs, with draggable split ratios
- **Tab names** follow the terminal title sent by the CLI (OSC 0 or 2), including Kimi Code session titles when available. Double-click a tab name or hover over the tab and click the pencil. The name stays with that tab when the workspace is restored. Clear it and save to resume automatic titles. The workspace name and launch command stay unchanged.
- **SSH workspaces** use OpenSSH, per-tab server profiles and optional tmux sessions that survive a disconnect.
- **[Jupyter terminals](#jupyter-terminals)** let you start a shell or attach to a running one by name. Closing the tab leaves the remote shell running.
- **Remote Codex**: launches `codex --remote ws://127.0.0.1:<proxy_port>` through a local loopback proxy to a remote `codex app-server` WebSocket endpoint; supports your existing remote auth, skills and environment
- **Codex message colors** follow the light or dark theme for recognized user turns and image labels, including scrollback. Manual launches in PowerShell or SSH keep the shell's own palette.
- **Local terminals**: PowerShell, CMD, Git Bash, WSL (auto-detected; selectable in Settings)
- **Run command** accepts multiple lines. Press `Enter` for a new line and `Ctrl+Enter` to start a workspace in your selected local shell.
- **Workspace templates** support named commands and multi-pane layouts. Enter a name in **Run command** to save a command template, or use **Capture** to save the current workspace.
- **Notifications**: OSC 7501 program status plus generic OSC 9 / 99 / 777 terminal notifications; `POST /api/notify` and `cmux-win cli notify` for scripts/hooks; notification center, unread badges and browser notifications
- [Browser automation](docs/browser.md) gives each `cmux browser open` page an isolated context. Use `snapshot`, `click`, `fill`, `eval` and `screenshot` on the same surface across commands. Add `--profile ID` for a forwarded remote page.
- **Built-in browser**: right-side browser panel; `localhost:<port>` on the remote host is forwarded over a raw TCP tunnel and rendered inline, with refresh and open-in-system-browser
- **Local preview** links appear in the header for addresses printed by the active terminal. Every three seconds cmux-win checks the local TCP listener list without making HTTP requests. Stopped ports disappear without resizing the terminal.
- **File upload**: drag files into the window or use the upload button to push local files to the remote upload directory; the remote path is inserted into the active terminal
- **UI**: light/dark themes, command palette (`Ctrl+K`), collapsible sidebar, custom dialogs, window controls in the desktop toolbar. Drag the workspace title or empty toolbar space to move the window, or double-click to maximize or restore it.
- **Persistence**: restore the active workspace, layout, notifications and each Codex tab’s own session from `state.json`. Templates are stored separately in `templates.json`.
- **Automation**: HTTP/WS API and `cmux-win cli` commands

## Terminal and agent status

Programs using [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status) can report ready, working, waiting for input, done or failed. The sidebar follows the root turn. A child agent completing its work does not finish the parent turn. A completed turn can leave the CLI open for another prompt. Remote Codex also uses live thread and turn events from its proxy.

PowerShell, CMD and Git Bash show **Program running** when the only activity signal is a long-lived child process. Silence or words in the terminal output never count as completion. This process check excludes shell built-ins, WSL and remote processes.

For local CLIs without working status reporting, use the optional commands below. Each prints a snippet to merge into the existing user configuration. Preserve other hooks and restart the CLI. In a local cmux-win PowerShell without `cmux` on PATH, use `& $env:CMUX_WIN_EXE cli agent-hook-config claude` or substitute the appropriate provider.

| CLI | Generate a snippet | User configuration |
|---|---|---|
| [Kimi Code](https://moonshotai.github.io/kimi-code/en/customization/hooks) | `cmux agent-hook-config kimi` | `~/.kimi-code/config.toml` |
| [Claude Code](https://code.claude.com/docs/en/hooks) | `cmux agent-hook-config claude` | `~/.claude/settings.json` |
| [Codex](https://developers.openai.com/codex/hooks/) | `cmux agent-hook-config codex` | `$CODEX_HOME/hooks.json`, usually `~/.codex/hooks.json` |
| [Gemini CLI](https://geminicli.com/docs/hooks/reference/) | `cmux agent-hook-config gemini` | `~/.gemini/settings.json` |

Review and trust Codex hooks in `/hooks`. The Windows Codex and Gemini snippets assume PowerShell. Check event support and shell quoting on older releases, especially Kimi versions using `~/.kimi/config.toml`. The helper sends the program, status, PTY generation and, when available, the working directory and a recognized session ID to the local service. It omits prompts and responses. Event coverage varies by provider. For example, the Gemini hooks cannot distinguish every interruption or failure.

## Windows installer

Setup follows the Windows display language without asking. Choose the install folder and an optional desktop shortcut on first install. Rerun setup to update, repair or uninstall. Use **Settings → Version and updates** to check for updates and select stable or preview builds. Automatic installation is opt-in for signed releases. Test builds require a manual download. See the [Windows x64 guide](docs/delivery.md) and [Releases](https://github.com/kuun993/cmux-win/releases).

## Run from source

On Windows 10 or 11 x64, install Git, Node.js 24, stable Rust with the MSVC toolchain, Visual C++ Build Tools and the Windows SDK. Use Edge for the browser window or build the Tauri host with WebView2. Local terminals work without a remote connection.

From the repository root, run these commands in PowerShell.

```powershell
npm ci --ignore-scripts
npm run build
npm run build:native
npm start
```

`npm start` starts the background service if needed and opens a window. The launcher automatically detects the optional desktop host after `cargo build --locked --manifest-path native/desktop/Cargo.toml`. In another terminal use `npm start -- cli status` or substitute `npm start -- cli` for `cmux` in the installed CLI examples. Save your work before running `npm start -- stop`, which ends local terminal processes.

Install optional tools for the features you use.

- SSH terminals need OpenSSH. The SSH file panel also needs `node` on the remote host. For the optional upload and tunnel service, use Node.js 24 on the remote host.
- Remote Codex workspaces need a local Codex CLI supporting `--remote-auth-token-env` and `--no-alt-screen` for both new and resumed sessions, plus a reachable remote `codex app-server`.
- Git Bash and WSL each need their own installation.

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
| `terminal_scrollback` | Maximum scrollback per terminal, 10,000–200,000 lines (default 50,000) |
| `terminal_buffer_mb` | In-memory output retained by the service per tab, 1–64 MiB (default 16 MiB, allocated on demand) |
| `restore_sessions` | Restore workspaces/terminals on server restart |
| `restore_history` | Opt into user-bound Windows DPAPI encryption of up to 32,768 characters of passive scrollback per tab |

In **Settings**, expand **Other settings** for session recovery and uploads, or **Advanced settings** for history, caching and network settings. For local port changes, choose **Save and restart**. The workbench waits for the new service to respond before reloading. If you change the workbench HTTP port, reopen cmux-win.

### How much history is available?

In **Settings → Advanced settings**, adjust these limits as needed. Changes apply immediately. Raising a limit cannot recover discarded output.

| Setting | What it controls |
|---|---|
| Terminal scrollback | How many lines you can scroll back in each open terminal. The default is 50,000 lines. |
| Output buffer | How much output the service can replay when it rebuilds a tab. Long lines and control sequences consume more of the 16 MiB default per tab. |
| Background views | How many inactive views keep their screen, selection and scroll position in memory. Choose 0, 1, 2 (default) or 4. |

When rebuilding a view, xterm.js uses the original window sizes for cursor movements and erases. The service keeps up to 32 recent size changes associated with output in memory. Earlier output may look different after replay. After a service restart, only the separate `restore_history` setting controls saved terminal output.

## Jupyter terminals

Choose **Manage servers → Add server → Connection type → Jupyter Server**. This connects directly to the server without kubeconfig, SSH or a local Python installation.

1. Enter a name and the server root. For a JupyterLab page at `https://example.org/user/demo/lab/tree/demo.ipynb`, use `https://example.org/user/demo/`. Use HTTPS for remote servers. For a trusted network that only offers HTTP, select **Allow insecure HTTP connections** before testing or saving. This sends the token, commands and output in plain text. The setting is off by default, applies to this server only and resets when you edit the address. Loopback HTTP needs no opt-in.
2. Enter a token for the user server in the Token field. Leave it blank for servers without authentication. Keep credentials out of the URL. **Test connection** only lists terminals. After **Save and select**, choose **New Jupyter terminal** or **Attach to existing terminal** and pick a terminal by name.
3. Closing a tab disconnects it. Run `exit` in the shell to end it. After a network interruption, cmux-win retries the same terminal after 1, 2, 4, 8 and 16 seconds. It does not resend keystrokes typed while disconnected. Server restarts and idle culling can end remote sessions.
4. The cmux-win service only keeps the token in memory. After a service restart, restored tabs are paused. Edit the connection to re-enter the token, verify the terminal name still identifies your session and reconnect.

Enable terminals and WebSocket access on the server. For JupyterHub, start your user server first and use its base URL. Browser sign-in, remote file browsing and port forwarding are unavailable for Jupyter connections. If the connection test succeeds but the shell fails to open, check terminal permissions and WebSocket forwarding on the reverse proxy.

## SSH and server profiles

Open **Manage servers** in the sidebar to see all saved connections. **Active** marks the server used for new terminals. Choose **Use** to switch servers, **Settings** to configure the default connection, **Edit** to change or remove a saved server, or **Add server** to create a connection.

Existing tabs, uploads, previews and saved layouts stay bound to their original server. Close its tabs before changing a connection target. The top-level configuration remains the `default` profile for existing installations.

For SSH, install the OpenSSH client on Windows and verify the host key using `ssh devbox` first. An SSH config alias can provide the user, port, key and jump host. A minimal example in `config.json` is

```json
{
  "active_profile": "dev",
  "profiles": [
    {"id": "dev", "name": "Development", "ssh_target": "devbox", "tmux": true}
  ]
}
```

- Opt into `integration: true` to update `~/.local/share/cmux-win/bin/cmux` on SSH login. The helper adjusts PATH for that session only, needs no sudo and leaves login scripts alone. Try `cmux notify "Build complete"` or `cmux browser open http://localhost:5173/demo` for a preview hint. Multiplexers may filter OSC notifications. Install tmux on the remote host to enable persistent sessions.
- Leave the working directory empty for the SSH home directory. With tmux installed on the remote Unix host, each tab gets a separate session. Closing a tab detaches it. Use `exit` inside the shell to end it, or `tmux ls` on the host to find detached sessions. New tabs from a template always get new sessions.
- On SSH exit code 255 the app retries after 1, 2, 4, 8 and 16 seconds. Plain SSH starts a fresh shell. Login or host-key failures can also return 255. Correct those first, then retry manually. Codex can resume a recorded thread if its upstream WebSocket drops unexpectedly and the CLI exits.
- SSH preview uses `ssh -W` with noninteractive authentication and requires forwarding on the remote host. For the legacy upload button, set `remote_host`, `files_host` and a separate `token_file` path. The file service then handles previews too.
- **Codex-only preview**. If the profile has neither a file service nor SSH, open the [browser panel](docs/browser.md#preview-through-codex), select the server and enter a port such as `8000`. Confirm the destination to start a temporary Node.js relay through Codex App Server. The server must allow `command/exec` and access to its own loopback interface.
- A named Codex profile uses its own `remote_host`, `remote_port` (443), `remote_ingress_host` and `token_file`. TLS defaults to enabled for named servers. Set `tls` to `true` on the legacy default to enable WSS, HTTPS and TLS tunnels. The certificate must match `remote_host`. Keep plaintext routes on a trusted local transport.

```bash
npm start -- cli profiles
npm start -- cli profiles dev
npm start -- cli new ssh dev /work
npm start -- cli new codex /work --profile default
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

3. **Optional: file upload and port tunneling** — run the standalone service as the workspace owner on the remote host using Node.js 24.

   ```bash
   CMUX_FILES_TOKEN_FILE=~/.codex/ws-token \
   CMUX_FILES_ROOTS=/home,/tmp,/apps,/workspace \
   node remote/remotefiles.ts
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

Use **Capture** in the sidebar or **Ctrl+K → Save workspace as template** to save the current layout. Task tabs are excluded. Select a template to return to a matching workspace or start it if none is open. Closing the workspace keeps the template. To launch another instance, edit, duplicate or delete a template, use **⋯**. To change a multi-pane template, arrange a workspace and select **Replace layout with current workspace**. Changes never restart open terminals.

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
| `Ctrl+C` | Copy selected terminal text to the local clipboard. With no selection, send the interrupt key. |
| `Ctrl+V` | Paste text in local shells, custom commands and local tasks. SSH, Jupyter and remote Codex tabs forward the key to the program. |
| `Ctrl+Shift+V` | Paste clipboard text in local and remote terminals. |
| `Shift` + wheel up | Start reading local history when a program tracks the mouse in the normal buffer. |
| `Shift` + drag | Select text when a terminal application handles the mouse. |
| `Shift+Enter` | Send Alt+Enter (ESC followed by CR) to insert a newline in programs that support it. Choose Ctrl+Enter or Alt+Enter in Settings, or let the terminal program handle the key. |
| `Ctrl+Shift+T` | New remote Codex workspace |
| `Ctrl+Shift+D` | Split right |
| `Ctrl+Shift+E` | Split down |
| `Ctrl+Shift+W` | Close current tab |
| `Ctrl+Shift+B` | Toggle sidebar |
| `Alt+1..9` | Switch workspace |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Increase, decrease or reset terminal font size (14 px) |

Switching workspaces in the same window remembers the focused pane and each terminal’s zoom. Scroll position is restored within the available output buffer.

## Run commands and save workspace templates

Select **Run command**, set the shell to PowerShell, the working directory to `D:\work\project` and the command to `kimi resume`. Kimi manages its own conversation history. CMD joins nonempty lines with ` & `. For multiline scripts use PowerShell, Git Bash or WSL.

Entering a name enables **Save as workspace template** by default. **Save only** creates no process. **Save and run** starts the workspace immediately. Uncheck the template option for a standalone command. A blank name uses the first command line.

After closing the last tab, select **Review and run** to inspect the command. Edits here affect only this workspace. **Reopen layout** starts the tabs of a saved multi-pane layout. Restoring a workspace never automatically runs custom commands.

Standalone commands can be remembered per workspace and per shell. In an older empty workspace, select **Run command → Fill in last command** and check the text before running. Windows uses DPAPI to protect newly saved command records, including those in templates created through the UI. Open tab configurations, titles and hand-written templates may contain plaintext. Keep credentials out of commands.

## Session restore

A resumed Codex tab shows **Restoring** while it waits for the thread status. If you enabled **Diagnostics → Restore terminal output** before restarting, **Previous output** shows up to 32,768 saved characters, even after a full-screen program clears the terminal.

If a snapshot is unreadable, the service tries the previous valid `state.backup` and reports recovery in Diagnostics. Optional scrollback also uses DPAPI. Task prompts, open tab commands, notifications, paths and layouts remain local metadata. Keep credentials out of those fields. Restored task and service terminals require manual confirmation.

When `restore_sessions` is enabled, the local proxy correlates successful Codex requests with their originating tab. The CLI sends a temporary per-process identifier to the proxy. Only the configured server token goes upstream. Neither value is saved in workspace state.

- Local tabs wait for you to reopen them individually. Each shows its last reported working directory or, if unavailable, its launch directory. If the folder has been removed, you can open a shell in the default directory instead.
- When a local CLI reports its identity, the tab can offer to resume a session by a validated ID from its hook or open a supported session picker. Review the command before it runs. Session IDs and working directories are stored in local workspace metadata.
- Remote Codex tabs resume their saved thread IDs, even in the same directory. A new tab with no turns reopens empty. Older state files without an ID open the session picker. An ID must still exist on the configured remote.
- [Jupyter tabs](#jupyter-terminals) stay paused after a service restart. Re-enter the token in **Manage servers** if required, then select **Reconnect** on the tab.
- Restored custom commands stay paused. Select **Review and run** to inspect the command, then **Run command** to run it once from the original launch directory. Explicitly creating a workspace from a template still runs its commands.
- If a terminal fails to launch during restore, the tab stays available for retry. The API accepts `POST /api/terminals/{tid}/start` for a paused or failed tab. Starting it twice returns HTTP 409. Use POST for restart as well.
- If a template fails to launch, cmux-win closes the terminals it started for that template. This cannot undo side effects of commands that already ran.

## Tests

After the source build, run `npm test`, `cargo test --locked --manifest-path native/service/Cargo.toml` and `npm run test:integration`. See the [runtime guide](docs/runtime.md) for browser setup, Windows PTY checks and the remaining Rust tests.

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

- **cmux-win regression** checks the merge diff, TypeScript, JavaScript and JSON, builds the UI and Rust components, then runs Linux regression tests including real Chromium browser actions.
- **cmux-win Windows PTY** checks real Windows shells with Rust ConPTY, the service, launcher and Windows DPAPI.

Keep these job names in sync with the required checks in the `main` ruleset. A workflow alone does not prevent merging.

An additional [Windows installer check](.github/workflows/windows-delivery.yml) installs a preview package on a clean Windows x64 runner, exercises the CLI, browser and service restart, and checks data preservation after uninstall. It also tests WebView2, tray integration, 20 separate Git worktrees with CMD and an upgrade and rollback fixture. Only protected version tags can trigger the separate signing and release job.

## Known limitations

- Reopening a local tab starts a new process. A service restart ends running local jobs. There is no generic remote PTY daemon yet.
- A Windows client talking to a Linux remote app-server shows `failed to refresh skills: ... AbsolutePathBuf deserialized without a base path`; this is an upstream Codex remote cross-OS path decoding issue affecting the skills list only. Chat and command execution are unaffected.
- If framing is blocked by `X-Frame-Options` or CSP, switch from quick preview to the automation panel or an external browser.

## License

This project is licensed under **GPL-3.0-or-later**. Bundled third-party component: `xterm.js` and its addons in `static/vendor/` are MIT-licensed.
