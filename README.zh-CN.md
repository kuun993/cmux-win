# cmux-win

[English](README.md) | 简体中文

cmux-win 把 Windows、WSL、SSH 和 Jupyter 终端、Git 工作树及 Agent 页面放进同一个工作台。桌面宿主使用 Tauri 2 和 WebView2。Rust 服务管理工作区和 ConPTY 终端，关闭窗口后终端继续运行。

### Windows 工作台

首次启动可直接打开项目目录、选择 WSL 发行版、连接 SSH 开发机或创建开发任务。安装版还支持在资源管理器中右键打开文件夹。按 `Ctrl+K` 查看全部命令。用 `Ctrl+=` 和 `Ctrl+-` 调整终端字号，`Ctrl+0` 恢复默认 14 px。在同一窗口切换工作区会记住分屏焦点和各终端字号，并在缓冲区允许时恢复滚动位置。打开「诊断」可检查环境和 SSH 登录、查看服务内存、设置托盘和 `Ctrl+Alt+M` 唤起窗口。托盘和全局快捷键只在 WebView2 桌面窗口可用。

在「配置 → 界面语言 / Language」选择简体中文或 English，点击「保存配置」即可切换。英文界面可从 **Settings → Language → Save settings** 切回。语言偏好保存在当前客户端，切换时无需重启服务，终端会话、命令和用户输入保持原样。程序输出、系统和远端服务返回的部分消息会保留原文。

侧栏会区分「程序运行中」和 AI 的「运行中」。例如，Kimi Code 完成回复后可以显示「已完成」，即使仍能继续输入。详见[终端和 AI 状态](#终端和-ai-状态)。

#### 终端滚动与输入

在「配置 → 终端渲染引擎」中选择 xterm.js（默认）或 Windows Terminal。设置适用于本机、SSH、Jupyter 和远程 Codex 标签。切换引擎会重新连接正在运行的终端。

- 新建和恢复的远程 Codex 会话都使用 `--no-alt-screen`。可直接用滚轮查看 Codex 已输出到终端的内容。已有标签需要重新启动 Codex 进程才会生效。
- 远程 Codex 滚到顶部后继续上滚，或点标签栏的「会话记录」，可只读查看远端保存的提问和回答。每页读取 6 轮，继续上翻可查看更早的消息。按 `Esc` 返回终端。需要当前会话保持连接。若服务端没有 `thread/turns/list`，会尝试用 `thread/read` 读取整段会话，响应上限为 8 MiB。如需查看工具输出，或无法读取记录，可尝试在 Codex 中按 `Ctrl+T` 打开记录，`PageUp` 上翻，`Q` 返回。
- 向上滚动查看历史。如果程序接管了鼠标，在普通缓冲区按住 `Shift` 向上滚动，再松开 `Shift` 继续翻阅。使用备用屏幕的全屏程序自行处理滚轮。
- xterm.js 在调整分屏大小或切换工作区时会尽量保留顶部正在阅读的内容，即使长行重新换行。
- 如果 Windows Terminal 和 xterm.js 的历史行数不一致，翻阅期间由 xterm.js 统一显示内容和选区，回到底部后恢复原生渲染。

工作台已禁用浏览器默认右键菜单。在本地或远程终端中，拖动选中文字后按 `Ctrl+C` 可复制到本机剪贴板。没有选区时，`Ctrl+C` 会向终端发送中断信号。如果程序接管了鼠标，请按住 `Shift` 拖动选取。

本机终端、自定义命令和本机任务可用 `Ctrl+V` 或 `Ctrl+Shift+V` 粘贴文字。SSH、Jupyter 和远端 Codex 标签用 `Ctrl+Shift+V` 粘贴文字，`Ctrl+V` 留给远端程序处理。

通过「远程 Codex」打开的标签会让可识别的用户消息和图片标签跟随深浅主题，切换主题时历史消息也会一起换色。在 PowerShell 或 SSH 中手动运行 Codex 时保留原有终端配色。

终端默认将 `Shift+Enter` 映射为 `Alt+Enter`（ESC 后接回车），在支持该组合键的程序中换行。`Enter` 保持原有行为。在「配置 → 终端换行快捷键」可改用 `Ctrl+Enter`、`Alt+Enter` 或交给终端程序处理。保存后立即生效。

聚焦的分屏会高亮标签和左边缘。断线期间仍能翻阅和复制，重新连接并确认终端可用后恢复输入。

#### 文件、任务与预览

- [文件面板](docs/workspace-files.md)支持在本机、WSL、SSH 之间拖拽文件，粘贴截图，查看或编辑文本。单文件上限 32 MiB。
- 工作区下方的**任务**列表汇集开发任务、单 Agent 和多会话协作。点 **＋ → 会话任务** 选择模式。可并行启动多个任务，切换时后台继续运行。每组协作只列出协调者，在「协作进度」查看各轮分工、成员所在机器和目录。任务已完成或部分完成后，选「仅追问」向协调者提问，或选「继续协作」补充要求、指定成员。每次继续协作都按原轮次上限重新计数，可能产生额外费用。不同机器间不自动同步文件。同一会话不能同时被多个任务占用。会话任务记录保留在内存中，清除记录或重启服务后移除。
- **多会话协作** 支持一名协调者和 1–4 个 Worker。每位成员先选位置。选「本机」后，从已检测到的 Codex、Kimi Code、Claude Code 和 Gemini CLI 中选择。选远程服务器后自动使用 Codex，本机需已安装 Codex CLI。两种位置都可以新建或续接会话。本机可选文件夹或手填路径，远程可手填绝对路径，也可从该服务器的默认目录和已打开会话的目录中选择。已有会话按 CLI 和位置筛选，只能续接已记录 ID 的空闲工作区标签。目录有记录时自动填入，可为本次协作修改。部分 CLI 需要在原项目目录下续接。协作消息会写入原会话。请保留对应标签，协作期间避免同时输入。本地标签需要 Hook 上报会话 ID。检测到 CLI 后仍需自行登录。协调者每轮根据结果决定追问、返工、换人或结束。默认自主协调，无需指定执行轮数。默认上限为 3 轮，可在「高级设置」中调整为 1–8 轮。跨机器或不同远程配置的自动传递需单独授权，也可以逐轮确认。Kimi 批处理会自动执行工具，须另行勾选。提示词会出现在进程参数里，勿填写密钥。调用 CLI 可能消耗额度。并行改代码请指定不同工作树。
- [并行开发任务](docs/workspace-tasks.md)为每个需求创建独立的本机 Git 工作树、分支、终端和端口。单批最多 8 个任务。支持检查 Diff、只读查询 PR、交回审阅意见，并可按需启动可信服务和验证页面。
- 终端输出中的本地地址会显示为预览按钮。点击后打开对应环境的[浏览器面板](docs/browser.zh-CN.md)，可接管 Agent 正在使用的页面再交还。页面加载成功后仍需核对实际功能。

### 运行架构

| 部分 | 当前实现 | 兼容方式 |
|---|---|---|
| 桌面 | [Tauri 2 原生窗口](native/desktop/README.md)、托盘、通知、快捷键 | 宿主不可用时尝试 Edge，可用 `CMUX_WIN_WINDOW=edge` 指定 Edge |
| 终端 | 本机进程使用 ConPTY，Jupyter 使用 WebSocket，默认使用 xterm.js，可选 [Windows Terminal 原生渲染](native/desktop/README.md) | 源码版需同时构建 `native/pty` 和服务 |
| 工作台 | TypeScript 处理工作区树、连接、启动与诊断，React 负责任务面板 | 文件面板、浏览器面板和部分工作区控件保留 JavaScript |
| 服务 | Rust 提供 CLI、HTTP、WebSocket、SSH 转发、Jupyter 连接和 Codex 代理 | 沿用现有服务器配置、工作区布局及命令入口 |
| 后台任务 | TypeScript 按需处理任务、文件操作和浏览器自动化 | Windows 安装包随附 Node.js 24 和 `playwright-core` |
| 数据 | 工作区和任务保留 JSON，启用的加密输出单独写入 SQLite | 可读取旧版内嵌历史。回退旧版前请备份整个数据目录 |

[开发、验证和迁移说明](docs/runtime.md)包含启动参数、回退办法和测试范围。

### 功能

- **工作区树**：工作区 → 分屏面板 → 标签页，支持拖动调整分屏比例
- **终端标签名称**默认跟随 CLI 发出的标题（OSC 0 或 2），例如 Kimi Code 的会话名。双击标签名，或将鼠标移到标签上点击铅笔，即可单独命名。手动名称随标签恢复，不会修改工作区名称或启动命令。清空名称并保存即可恢复自动跟随。
- **SSH 工作区**支持多服务器、按标签绑定连接和断线重连，可用远端 tmux 保留进程。
- **[Jupyter 终端](#jupyter-终端)** 支持新建 Shell 或按编号接入已有终端。关闭标签只断开连接，远端 Shell 继续运行。
- **远程 Codex**：通过本机回环代理连接远端 `codex app-server` WebSocket，沿用远端登录、模型、Skills 和文件环境
- **本地终端**：PowerShell、CMD、Git Bash、WSL（自动检测，可在配置里选择默认终端）
- **运行命令**支持多行。用 `Enter` 换行，按 `Ctrl+Enter` 或点「创建并运行」在所选本地终端执行。
- **工作区模板**支持命名的启动命令、多标签和分屏。在「运行命令」中填名称可保存命令模板，点「保存当前」可保存工作区布局。
- **通知**：程序上报的 OSC 7501 状态和通用 OSC 9 / 99 / 777 通知；支持 `POST /api/notify` 和 `cmux-win cli notify`；通知中心、未读角标、浏览器通知
- [浏览器自动化](docs/browser.zh-CN.md) 支持 `cmux browser open` 创建隔离页面，通过页面 ID 跨命令执行 `snapshot`、`click`、`fill`、`eval` 和 `screenshot`。加 `--profile ID` 可打开远端预览。
- **内置浏览器**：右侧浏览器面板，输入 `localhost:<端口>` 可通过原始 TCP 隧道访问远端本地服务，支持刷新和在系统浏览器打开
- **本机预览**显示在标题栏。对当前终端输出过的本机地址，每 3 秒检查一次 TCP 监听列表，不发送 HTTP 请求。端口停止监听后入口消失，终端高度保持不变。
- **文件上传**：拖拽文件或点击上传按钮，把本地文件传到远端 `upload_dir`，并自动把远端路径填入当前终端
- **界面**：深浅主题、命令面板（`Ctrl+K`）、侧栏折叠、自绘弹窗、桌面版窗口按钮集成在工具栏右侧。拖动工作区标题或工具栏空白处可移动窗口，双击可最大化或还原。
- **持久化**：`state.json` 保存当前工作区、布局、通知和每个 Codex 标签的会话 ID，模板单独保存在 `templates.json`。
- **自动化**：HTTP/WS API 与 `cmux-win cli`

### 终端和 AI 状态

支持 [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status) 的程序可直接报告「就绪」「运行中」「等待你」「已完成」「本轮失败」。以主任务为准，子任务完成不改变主任务状态。远程 Codex 还会通过代理同步当前会话的状态。已完成只表示本轮结束，退出终端才显示「已退出」。

仅检测到本机 PowerShell、CMD 或 Git Bash 有持续运行的子进程时，显示「程序运行中」。不会因为静默时间长或正文出现 done 就判定成功。子进程检测不覆盖 Shell 内置命令、WSL 和 SSH 远端进程。

如果本机 CLI 没有上报状态，或中间终端过滤了控制序列，可在 cmux-win 的本机 PowerShell 里用以下命令生成可选的 hooks 配置。命令只打印片段。将所需条目合并到已有配置中，保留其他 hooks，再启动对应 CLI。

| 程序 | 生成配置片段 | 用户配置文件 |
|---|---|---|
| [Kimi Code](https://moonshotai.github.io/kimi-code/en/customization/hooks) | `cmux agent-hook-config kimi` | `~/.kimi-code/config.toml` |
| [Claude Code](https://code.claude.com/docs/en/hooks) | `cmux agent-hook-config claude` | `~/.claude/settings.json` |
| [Codex](https://developers.openai.com/codex/hooks/) | `cmux agent-hook-config codex` | `~/.codex/hooks.json` 或 `$CODEX_HOME/hooks.json` |
| [Gemini CLI](https://geminicli.com/docs/hooks/reference/) | `cmux agent-hook-config gemini` | `~/.gemini/settings.json` |

若 `cmux` 不在 PATH 中，可用 `& $env:CMUX_WIN_EXE cli agent-hook-config claude`。Codex 需在 `/hooks` 中审阅并信任配置。Windows 的 Codex 和 Gemini 片段按 PowerShell 生成。使用其他 Shell 或旧版 CLI 时请核对命令和事件名，旧版 Kimi 的 `~/.kimi/config.toml` 不适合直接套用新版片段。

钩子向本机服务报告程序标识、状态和本次终端启动编号。若事件带有工作目录和可识别的会话 ID，也会一并报告。不会转发提示词或回复。各 CLI 能报告的事件不同，例如 Gemini 的配置只覆盖就绪、开始、工具授权、继续执行和结束。没有可靠信号时，仍可能看不到某一轮的结果。

### Windows 安装包

安装程序自动匹配 Windows 显示语言，不再弹出语言选择框。应用内仍可切换中英文。

首次安装可选目录和桌面快捷方式，重新运行安装包可升级、修复或卸载。在 **配置 → 版本与更新** 查看版本、检查更新或切换稳定版与预览版。正式签名包可开启自动安装，临时密钥测试包需手动下载。详见 [Windows 安装与迁移指南](docs/delivery.zh-CN.md) 和 [发布页](https://github.com/kuun993/cmux-win/releases)。

### 从源码运行

在 Windows 10 或 11 x64 准备 Git、Node.js 24、Rust stable MSVC、Visual C++ Build Tools 和 Windows SDK。可直接使用 Edge 打开工作台，使用 Tauri 桌面宿主还需 WebView2。只使用本机终端时可省略远端配置。

在仓库根目录打开 PowerShell，依次执行以下命令。

```powershell
npm ci --ignore-scripts
npm run build
npm run build:native
npm start
```

`npm start` 按需启动后台服务并打开窗口。可选的桌面宿主通过 `cargo build --locked --manifest-path native/desktop/Cargo.toml` 构建，启动器会自动查找。另开终端运行 `npm start -- cli status` 检查服务。下文安装版命令中的 `cmux` 可替换为 `npm start -- cli`。`npm start -- stop` 会停止服务并结束本机终端，请先保存工作。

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
| `terminal_scrollback` | 每个终端可上翻的历史行数上限，默认 50,000 行，可设 10,000–200,000 行 |
| `terminal_buffer_mb` | 每个标签在服务内存中保留的输出，默认 16 MiB，可设 1–64 MiB，按需占用 |
| `restore_sessions` | 重启时是否恢复工作区与终端 |
| `restore_history` | 默认关闭。使用 Windows DPAPI 加密保存每个标签最后 32,768 个字符，恢复为静态文本 |

在「配置」中可直接修改终端和远端目录等常用选项。展开「其他配置」可设置会话恢复和文件上传。展开「高级配置」可调整历史行数、输出缓存、后台保留视图和网络参数。修改本机端口后，选择「保存并重启服务」。重启期间请等待新服务就绪，超时可点「重新检查服务」。如修改了工作台的本地服务端口，请重新打开 cmux-win。

#### 能上翻多少历史？

在「配置 → 高级配置」中调整以下选项，保存后立即生效。调大上限无法找回已丢弃的内容。

| 选项 | 作用 |
|---|---|
| 终端历史行数 | 限制每个打开的终端能上翻的行数，默认 50,000 行。 |
| 会话输出缓存 | 决定重建标签时能回放多少输出，默认每个标签 16 MiB。长行和控制序列会占用更多缓存。 |
| 后台保留视图 | 保留最近几个后台终端的画面、选区和滚动位置，默认 2 个，可选 0、1、2 或 4 个。 |

重建视图时，xterm.js 会按输出时的窗口尺寸处理光标移动和擦除指令。服务只在内存中保留最近 32 段输出的尺寸记录，连续使用同一尺寸的输出算一段。更早的画面可能无法完全还原。服务重启后能恢复的输出由 `restore_history` 单独控制。

### Jupyter 终端

在侧栏依次选择「管理服务器 → 添加服务器 → 连接类型 → Jupyter Server」。连接直接使用 Jupyter 服务，无需 kubeconfig、SSH 或本机 Python。

1. 填写服务器名称和根地址。例如 JupyterLab 地址为 `https://example.org/user/demo/lab/tree/demo.ipynb` 时，填写 `https://example.org/user/demo/`。远程连接建议使用 HTTPS。若可信网络中的服务器只提供 HTTP，请在测试或保存前勾选「允许不安全的 HTTP 连接」。Token、命令和终端输出会以明文传输。选项默认关闭，只对当前服务器生效，修改地址后需重新勾选。本机回环地址可直接使用 HTTP。
2. 在 Token 一栏填写该用户服务接受的令牌，免认证时留空。不要把令牌放进 URL。「测试连接」只读取终端列表。「保存并选用」后可新建终端，也可以「接入已有终端」并选择终端编号。
3. 关闭标签只断开连接。在 Shell 中执行 `exit` 可结束它。网络中断后，工作台会间隔 1、2、4、8、16 秒尝试接回原终端，断线期间的按键不会补发。Jupyter 的空闲清理策略和服务重启均可能结束终端。
4. Token 只保存在本次 cmux-win 服务的内存中。服务重启后标签暂停，请先在「管理服务器」编辑该连接，补填 Token，再确认远端终端仍对应原会话并重新连接。

服务器需要启用终端并允许 WebSocket。使用 JupyterHub 时，请先启动个人服务，使用其实际根地址。仅支持终端连接，暂不支持网页登录、远端文件面板或端口转发。如果测试连接成功却打不开终端，请检查终端执行权限和反向代理的 WebSocket 转发设置。

### SSH 和多服务器

打开侧栏「管理服务器」即可看到默认连接和所有已添加的服务器。列表会标出「当前选用」，点「选用」可直接切换。默认连接点「配置」修改，其他连接点「编辑」修改或删除。点「添加服务器」才会打开新建表单。

切换服务器只影响新建终端，已有标签、文件上传、预览和保存的布局仍使用各自的服务器。修改连接地址前请先关闭关联标签。旧版顶层配置继续作为 `default` 使用。

在 Windows 启用 OpenSSH 客户端，先执行 `ssh devbox` 确认主机密钥。用户名、端口、密钥和跳板机可以沿用 SSH 配置别名。`config.json` 的最小示例如下。

```json
{
  "active_profile": "dev",
  "profiles": [
    {"id": "dev", "name": "开发机", "ssh_target": "devbox", "tmux": true}
  ]
}
```

- 目录留空时进入 SSH 主目录。远端 Unix 主机装有 tmux 时可以启用会话保留。每个标签各有一个会话，关闭标签只会断开连接。在终端执行 `exit` 可结束会话，远端执行 `tmux ls` 可查看保留的会话。通过模板新建时会分配新会话。
- 可选的 `integration: true` 在 SSH 登录时更新远端用户的 `~/.local/share/cmux-win/bin/cmux`，只调整当前会话的 PATH。支持 `cmux notify "构建完成"` 和 `cmux browser open http://localhost:5173/demo` 预览提示。无需 sudo，不修改登录脚本。SSH 文件面板需要远端可以执行 `node`。终端复用器可能过滤 OSC 通知。
- SSH 返回 255 后会间隔 1、2、4、8、16 秒重试。重试进度显示在标签栏右侧，重试用尽后可查看历史并点「重新连接」。断线期间的按键不会补发。同一服务的输出仍在缓冲区时，只追加重连期间遗漏的内容。普通 SSH 重连会启动新 shell。认证和主机密钥错误也可能返回 255，请修复后手动重试。Codex 上游 WebSocket 意外断开且 CLI 退出时，可按已记录的会话 ID 恢复。
- SSH 预览通过 `ssh -W` 连接，需要非交互式认证，且服务器允许转发。原有上传按钮需额外配置 `remote_host`、`files_host` 和独立的 `token_file` 路径，配置后预览也使用文件服务。
- **仅配置 Codex 时预览网页**。没有配置文件服务或 SSH 时，在[浏览器面板](docs/browser.zh-CN.md#通过-codex-预览)选中服务器，输入端口（如 `8000`），核对目标后点击「启动预览」。远端需要有 Node.js，且 Codex App Server 允许 `command/exec` 访问自身回环地址。
- 每个 Codex 服务器单独填写 `remote_host`、`remote_port`（默认 443）、`remote_ingress_host` 和 `token_file`。新增服务器默认开启 TLS。旧版默认服务器可设置 `tls` 为 `true`，对 WebSocket、上传和预览隧道启用 TLS。证书需匹配 `remote_host`。明文连接只适用于受信任的本地传输。

```bash
npm start -- cli profiles
npm start -- cli profiles dev
npm start -- cli new ssh dev /work
npm start -- cli new codex /work --profile default
```

工作区、标签、分屏、模板和端口转发接口可传 `profile_id`，上传时用同名查询参数。向 `POST /api/profiles/select` 发送 `{"profile_id":"dev"}` 可切换默认选择。

### 远端配置

1. 远端启动 `codex app-server --listen ws://0.0.0.0:18790 --ws-auth capability-token --ws-token-file ~/.codex/ws-token`，token 文件不能有末尾换行。
2. 用 Nginx/Traefik/Caddy 等把 WebSocket 暴露到 `remote_host:remote_port`，Host 对应 `remote_ingress_host`；本机代理会自动改写 Host 并注入 `Authorization: Bearer <token>`。
3. 如需上传和隧道服务，在远端以工作区所属用户执行 `node remote/remotefiles.ts`，需要 Node.js 24。服务提供 `/upload`、`/download`、`/tunnel` 和 `/health`，默认监听 `0.0.0.0:18793`。用 `CMUX_FILES_HOST`、`CMUX_FILES_PORT` 修改监听地址，`CMUX_FILES_ROOTS` 限制可访问目录，`CMUX_FILES_TOKEN_FILE` 指定令牌文件。将 `files_host` 的请求转发到该服务。

### 运行命令与工作区模板

例如，要在项目目录打开 Kimi 会话选择器，点「运行命令」，填写名称「采购订单」，选择 PowerShell，工作目录填 `D:\work\project`，启动命令填 `kimi resume`。可恢复的对话由 Kimi 自身和工作目录决定。

- 填名称会默认勾选「保存为工作区模板」。点「仅保存」不会启动进程，点「保存并运行」可立即打开工作区。取消勾选可只运行命令。留空名称时默认用命令首行命名工作区。
- 点侧栏的模板会优先切换到对应工作区。关闭最后一个标签后，点「查看并运行」可核对命令，修改只影响当前工作区。多分屏模板可点「重新打开布局」。关闭整个工作区仍保留模板，之后点击会重新启动。恢复工作区不会自动执行自定义命令。
- 模板右侧「⋯」可编辑、复制、删除或新开独立实例。模板更改不会重启已有终端。要调整多个标签和分屏，先在工作区摆好布局，再选「用当前工作区更新布局」。点「保存当前」或用 `Ctrl+K` 可另存为新模板。任务标签不包含在模板中。
- 不使用模板时「记住命令」会按工作区保留最近的启动配置，各终端类型也会记住最近一次成功启动的命令。旧版空工作区可点「运行命令 → 填入最近命令」，核对后再运行。
- 安装版模板保存在 `%LOCALAPPDATA%\cmux-win\templates.json`。Windows 使用当前用户密钥保护通过界面新建的命令记录。旧模板中的明文 `command` 仍可使用。标签配置、标题和手写模板可能包含明文，请勿写入密钥。
- CMD 把非空行用 ` & ` 串联。需要多行脚本语法时请选 PowerShell、Git Bash 或 WSL。

### 恢复会话

开启「诊断 → 恢复终端输出」后，重启前已有加密记录的标签可点「上次输出」查看最后 32,768 个字符。全屏程序重绘不影响这份静态文本。远程 Codex 加载已有对话时先显示「恢复中」，收到状态后再显示运行、等待或就绪。

服务读取会话失败时尝试上一次可用的 `state.backup`，诊断页显示恢复结果。恢复输出需要使用原 Windows 用户，历史可能包含敏感内容。该加密仅覆盖终端回显。任务需求、命令、通知、工作目录与布局仍存入本机数据目录，避免在这些位置填写敏感信息。恢复的任务和服务需手动启动。

远程 Codex 需要本机 CLI 在新建和恢复会话时都支持 `--remote-auth-token-env` 和 `--no-alt-screen`。每个进程通过临时标识关联标签。本机代理只向上游发送配置的服务令牌，两者均不写入工作区状态。

开启 `restore_sessions` 后，重启服务时按以下方式恢复：

- 本地终端逐个显示「待恢复」。点「恢复终端」只启动当前标签，优先进入上次上报的工作目录。没有上报记录时显示启动目录。原目录不可用时，可选择「在默认目录打开」。
- 识别到本地 AI 程序后，若钩子提供了有效的会话 ID，可确认命令后恢复对应会话。缺少 ID 时，支持选择会话的程序会提供「选择会话」。目录和会话 ID 保存在本机工作区记录中。
- 同目录的远程 Codex 标签各自恢复原会话。没有发起过对话的新标签重新打开为空白会话，缺少 ID 的旧记录打开会话选择器。已保存的会话需要在当前远端仍然存在。
- [Jupyter 标签](#jupyter-终端)保持暂停。需要认证时先在「管理服务器」补填 Token，再点标签里的「重新连接」。
- 自定义命令暂停执行。点「查看并运行」核对命令，确认后从原启动目录执行一次。主动从模板新建工作区时仍会执行模板命令。
- 终端启动失败时保留标签和错误提示，修复环境后可重试。暂停或启动失败的标签也可以通过 `POST /api/terminals/{tid}/start` 启动，重复启动返回 HTTP 409。重启终端同样需要使用 POST。
- 模板启动失败会关闭本次创建的终端。已经执行的命令产生的文件等变更无法自动撤销。

### 回归测试

按上文构建后，运行 `npm test`、`cargo test --locked --manifest-path native/service/Cargo.toml` 和 `npm run test:integration`。浏览器准备方式、Windows 终端检查和其他 Rust 测试见[运行指南](docs/runtime.md)。

### PR 规范

#### 命名约定

分支和 PR 标题使用相同的类型，按改动的主要目的选择。常用类型有 `feat`（新功能）、`fix`（修复）、`docs`（文档）、`test`（测试）、`ci`（自动化检查）、`refactor`（重构）和 `chore`（维护）。

| 对象 | 格式 | 示例 |
|---|---|---|
| 分支 | `<类型>/<简短描述>`，描述用小写英文，单词之间用连字符 | `ci/required-pr-checks` |
| PR 标题 | `<类型>: <动作和结果>` | `ci: check regressions and Windows PTY on pull requests` |
| 提交标题 | `<类型>: <本次提交的改动>` | `docs: explain pull request conventions` |

以上是协作约定，CI 不校验命名。按 [PR 模板](.github/pull_request_template.md) 说明要解决的问题、改动内容、验证步骤和结果，列出风险及尚未验证的平台。

#### 合并门禁

从最新 `main` 创建分支，提交目标为 `main` 的 PR。[分支规则](https://github.com/kuun993/cmux-win/rules/30098873) 禁止直接推送到 `main`。合并前需解决全部评审对话，当前不强制要求他人批准。

如果 `main` 有新提交，先将最新变更同步到 PR 分支，再等待最新版本通过以下两项 [GitHub Actions 检查](.github/workflows/pr-checks.yml)。仅修改文档的 PR 也要通过这两项检查。

- **cmux-win regression** 在 Linux 上检查合并差异、TypeScript 类型、React 构建、JavaScript 语法、Rust 组件和 JSON 文件，再运行回归测试，包括真实 Chromium 页面交互。
- **cmux-win Windows PTY** 通过 Rust ConPTY 启动 Windows 终端，并验证本机服务、启动器、命令输出、退出状态和 Windows DPAPI。

修改任务名称时需同步更新 `main` 规则集中的必需检查。仅添加工作流无法阻止合并。

[Windows 安装包检查](.github/workflows/windows-delivery.yml)还会在干净的 Windows x64 运行器上安装预览包，验证启动、CLI、浏览器、服务重启和卸载后保留数据。另有 WebView2、系统托盘、20 个独立工作树的 CMD 命令回执以及同一测试密钥下的安装升级与回退检查。只有推送受保护的版本标签才会进入签名发布流程。

### 已知限制

- 重启服务会结束本地进程，手动恢复标签会启动新进程。暂时没有通用远端 PTY 守护进程。
- Windows 客户端连 Linux 远端 app-server 时，Codex TUI 会提示 `failed to refresh skills: ... AbsolutePathBuf deserialized without a base path`，这是 Codex 跨 OS 路径解码的上游问题，只影响 skills 列表展示，不影响对话和命令执行。
- 快速预览受远端页面的 `X-Frame-Options` / CSP 限制时，可切换到自动化浏览器面板或外部浏览器。

## 许可证

本项目采用 **GPL-3.0-or-later** 授权。内置第三方组件 `static/vendor/` 下的 `xterm.js` 及其 addons 为 MIT 协议。
