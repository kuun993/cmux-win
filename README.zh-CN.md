# cmux-win

[English](README.md) | 简体中文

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
