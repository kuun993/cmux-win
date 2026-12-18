# cmux-win

English | [中文](#中文说明)

A Windows terminal workspace for local and remote coding agents. Built with a Python backend (`aiohttp` + ConPTY via `pywinpty`) and a WebView2/Edge frontend (`xterm.js`), with a custom frameless desktop window.

## Features

- **Workspace tree**: workspaces → split panes → tabs, with draggable split ratios
- **Remote Codex**: launches `codex --remote ws://127.0.0.1:<proxy_port>` through a local loopback proxy to a remote `codex app-server` WebSocket endpoint; supports your existing remote auth, skills and environment
- **Local terminals**: PowerShell, CMD, Git Bash, WSL (auto-detected; selectable in Settings)
- **Custom command workspaces**: start an independent workspace running a single command in the selected local shell
- **Workspace templates**: `templates.json` defines nested split layouts, tabs, terminal types, remote directories and initial commands; save the current workspace as a template from the command palette
- **Notifications**: Codex OSC 7501 state tracking plus generic OSC 9 / 99 / 777 terminal notifications; `POST /api/notify` and `cmux-win cli notify` for scripts/hooks; notification center, unread badges and browser notifications
- **Built-in browser**: right-side browser panel; `localhost:<port>` on the remote host is forwarded over a raw TCP tunnel and rendered inline, with refresh and open-in-system-browser
- **File upload**: drag files into the window or use the upload button to push local files to the remote upload directory; the remote path is inserted into the active terminal
- **UI**: light/dark themes, command palette (`Ctrl+K`), collapsible sidebar, custom dialogs, frameless window with draggable title area and window controls
- **Persistence**: workspace layout, templates and notifications are saved to `state.json`; on restart, workspaces are restored and Codex terminals resume the latest remote session
- **Automation**: HTTP/WS API and `cmux-win cli` commands

## Requirements

- Windows 10/11
- Python 3.11+ with:
  ```bash
  python -m pip install aiohttp pywinpty pywebview
  ```
  `pywebview` is optional; if unavailable the launcher falls back to an Edge app window.
- Node.js + `@openai/codex` for remote Codex workspaces
- Optional: Git Bash (for the `gitbash` shell profile) and WSL (for the `wsl` profile)
- Optional remote side:
  - A remote Linux host with `codex app-server` listening on a WebSocket port, reachable through an HTTP/WS reverse proxy
  - `remote/remotefiles.py` running on the remote host for file upload and port tunneling

## Quick start

```bash
git clone https://github.com/kuun993/cmux-win.git
cd cmux-win
python -m pip install aiohttp pywinpty pywebview
copy config.example.json config.json
# edit config.json for your remote host/token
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

Settings can also be edited live from the **Settings** dialog in the app. Changes are written back to `config.json`; port changes require a restart (the dialog offers "Save and restart").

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

## Known limitations

- Restored Codex terminals run `codex resume --remote ... --last -C <cwd>`; multiple Codex tabs pointing at the same remote directory all resume the latest session.
- Non-Codex terminals are respawned on server restart; there is no generic remote PTY daemon yet.
- A Windows client talking to a Linux remote app-server shows `failed to refresh skills: ... AbsolutePathBuf deserialized without a base path`; this is an upstream Codex remote cross-OS path decoding issue affecting the skills list only. Chat and command execution are unaffected.
- The built-in browser preview requires the remote app/service to allow framing; if a site sends `X-Frame-Options` or a restrictive CSP, use the external-browser button.

## License

This project is licensed under **GPL-3.0-or-later**. Bundled third-party component: `xterm.js` and its addons in `static/vendor/` are MIT-licensed.

---

## 中文说明

一个 Windows 本地的终端工作台，用于管理本机与远端 Coding Agent 会话。后端是 Python（`aiohttp` + `pywinpty` ConPTY），前端是 WebView2/Edge 窗口（`xterm.js`），带无边框自绘桌面外壳。

### 功能

- **工作区树**：工作区 → 分屏面板 → 标签页，支持拖动调整分屏比例
- **远程 Codex**：通过本机回环代理连接远端 `codex app-server` WebSocket，沿用远端登录、模型、Skills 和文件环境
- **本地终端**：PowerShell、CMD、Git Bash、WSL（自动检测，可在配置里选择默认终端）
- **自定义命令**：新建独立工作区并在所选本地终端中执行一条命令
- **工作区模板**：`templates.json` 定义嵌套分屏、多标签、终端类型、远端目录和初始命令；`Ctrl+K` 可把当前工作区保存为模板
- **通知**：Codex OSC 7501 状态 + 通用 OSC 9 / 99 / 777 通知；支持 `POST /api/notify` 和 `cmux-win cli notify`；通知中心、未读角标、浏览器通知
- **内置浏览器**：右侧浏览器面板，输入 `localhost:<端口>` 可通过原始 TCP 隧道访问远端本地服务，支持刷新和在系统浏览器打开
- **文件上传**：拖拽文件或点击上传按钮，把本地文件传到远端 `upload_dir`，并自动把远端路径填入当前终端
- **界面**：深浅主题、命令面板（`Ctrl+K`）、侧栏折叠、自绘弹窗、无边框窗口与窗口控制按钮
- **持久化**：布局、模板、通知保存到 `state.json`；服务重启后恢复工作区，Codex 终端用 `codex resume --remote ... --last -C <远端目录>` 恢复最近会话
- **自动化**：HTTP/WS API 与 `cmux-win cli`

### 快速开始

```bash
git clone https://github.com/kuun993/cmux-win.git
cd cmux-win
python -m pip install aiohttp pywinpty pywebview
copy config.example.json config.json
# 修改 config.json 里的远端地址、Host、token_file
python launch.py
```

`python launch.py` 会在需要时启动后台服务并打开窗口；`python launch.py stop` 停止服务。

### 配置

把 `config.example.json` 复制成 `config.json`（已加入 `.gitignore`），主要字段：

| 字段 | 说明 |
|---|---|
| `port` / `proxy_port` | 本地服务端口 / 本地 Codex WebSocket 代理端口 |
| `remote_host` / `remote_port` | 远端反向代理地址与端口 |
| `remote_ingress_host` | Codex app-server WebSocket 路由使用的 Host 头（如 `codex.example.com`） |
| `token_file` | 保存 Bearer token 的本地文件（无末尾换行） |
| `default_remote_cwd` | 新建远程 Codex 的默认远端目录 |
| `shell_profile` | 默认本地终端：`powershell` / `cmd` / `gitbash` / `wsl` |
| `files_host` | 远端文件/隧道服务使用的 Host 头（如 `files.example.com`） |
| `upload_dir` | 远端上传目录 |
| `restore_sessions` | 重启时是否恢复工作区与终端 |

配置也可以在界面「配置」弹窗里修改并保存；端口类修改需要重启，弹窗提供「保存并重启服务」。

### 远端配置

1. 远端启动 `codex app-server --listen ws://0.0.0.0:18790 --ws-auth capability-token --ws-token-file ~/.codex/ws-token`，token 文件不能有末尾换行。
2. 用 Nginx/Traefik/Caddy 等把 WebSocket 暴露到 `remote_host:remote_port`，Host 对应 `remote_ingress_host`；本机代理会自动改写 Host 并注入 `Authorization: Bearer <token>`。
3. 可选：运行 `remote/remotefiles.py` 提供 `/upload`、`/download`、`/tunnel`、`/health`，监听 18793，鉴权复用同一个 token，根目录由 `CMUX_FILES_ROOTS` 控制。

### 已知限制

- Codex 终端恢复时使用 `--last`，同一远端目录多个 Codex 标签都会接回最近会话。
- 非 Codex 终端在服务重启后会重新拉起，暂时没有通用远端 PTY 守护进程。
- Windows 客户端连 Linux 远端 app-server 时，Codex TUI 会提示 `failed to refresh skills: ... AbsolutePathBuf deserialized without a base path`，这是 Codex 跨 OS 路径解码的上游问题，只影响 skills 列表展示，不影响对话和命令执行。
- 内置浏览器受远端页面的 `X-Frame-Options` / CSP 限制时，请改用外部浏览器打开。

## 许可证

本项目采用 **GPL-3.0-or-later** 授权。内置第三方组件 `static/vendor/` 下的 `xterm.js` 及其 addons 为 MIT 协议。
