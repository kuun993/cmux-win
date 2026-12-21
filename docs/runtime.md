# Windows 运行组件与迁移

[中文首页](../README.zh-CN.md) · [English overview](../README.md) · [Windows 构建与发布](delivery.zh-CN.md)

## 从源码运行

在 Windows x64 上安装 Git、Node.js 24、Rust stable MSVC、Visual C++ Build Tools 和 Windows SDK。在仓库根目录打开 PowerShell。

```powershell
npm ci --ignore-scripts
npm run build
npm run build:native
npm start
```

- `npm run build` 执行类型检查，将前端输出到 `static/build`，将 TypeScript 后台程序输出到 `dist/worker.mjs`。修改前端或后台 TypeScript 后重新执行此命令。
- `npm run build:native` 使用 Cargo 锁文件构建 `cmux-pty` 和 `cmux-win`。后者提供本机服务、命令行、窗口启动和更新功能。
- `npm start` 按需启动后台服务并打开工作台。另开终端执行 `npm start -- cli status` 查看状态，用 `npm start -- cli doctor` 检查环境。安装版对应命令是 `cmux status` 和 `cmux doctor`。
- 关闭窗口后服务和终端继续运行。更新后台程序前先保存工作，执行 `npm start -- stop`。安装版使用 `cmux-win stop`。停止服务会结束本机终端。

## 桌面窗口

源码版可以直接使用 Edge。要启用托盘、原生通知和全局快捷键，请安装 WebView2 运行时，执行以下命令后重新打开窗口。

```powershell
cargo build --locked --manifest-path native/desktop/Cargo.toml
npm start
```

启动器会自动查找桌面宿主。默认优先使用 Tauri，宿主缺失或启动失败时尝试 Edge。设置 `CMUX_WIN_WINDOW=tauri` 可直接观察宿主启动错误，设置 `CMUX_WIN_WINDOW=edge` 可直接使用 Edge。终端固定使用 Rust 子进程，启动失败时保留错误信息。

## 进程和连接

```mermaid
flowchart LR
    UI["工作台 · WebView2 或 Edge"] <-->|"本机 HTTP / WebSocket"| API["Rust 工作区服务"]
    CLI["Rust CLI"] <-->|"本机 HTTP"| API
    API <-->|"独立管道"| PTY["Rust / ConPTY"]
    PTY --> Shell["Shell · WSL · OpenSSH · Agent"]
    API <-->|"按需启动"| Worker["Node.js 24 · TypeScript"]
    Worker --> Files["本机、WSL 与 SSH 文件"]
    Worker --> Tasks["Git 工作树与开发任务"]
    Worker --> Browser["Playwright · Edge 或 Chromium"]
    API --> Proxy["Codex WebSocket 代理与预览转发"]
    API --> JSON["配置、布局与模板 JSON"]
    API --> History["可选加密历史 SQLite"]
```

- [桌面宿主](../native/desktop/README.md)只给启动地址的顶层窗口提供桌面接口。快速预览使用受限 iframe。需要完整浏览器行为时使用[自动化面板](browser.zh-CN.md)。
- 每个终端使用独立的 Rust 子进程。服务通过标准输入管道传递启动参数、键盘输入和尺寸。输出管道先传进程 ID，再传终端数据。Windows 作业对象负责清理该终端所属进程。
- 安装包随附 Node.js 24 和 `playwright-core`。使用自动化浏览器还需 Edge 或 Chromium。Git、OpenSSH、Agent CLI 和其他可选 Shell 请按需安装。
- SSH 终端和 SSH 预览转发使用 OpenSSH。通过[文件面板](workspace-files.md)操作远端文件还需远端非交互式会话可以执行 `node`。独立的上传和隧道服务可用 `node remote/remotefiles.ts` 启动，仅在配置 `files_host` 时使用。
- Codex 代理仅在回环地址监听。每个 CLI 进程有独立的本机路由标识。上游使用所选服务器的令牌文件，令牌内容和临时标识均不会写入工作区快照。

## 数据与回退

源码版默认使用仓库根目录，可用 `CMUX_WIN_DATA_DIR` 覆盖。安装版使用 `%LOCALAPPDATA%\cmux-win`。

- `state.json` 和 `state.backup` 保存工作区布局，`tasks.json` 保存开发任务。恢复时自定义命令和任务暂停，需手动检查后启动。
- 终端输出恢复默认关闭。启用后，Windows DPAPI 加密的输出写入 `state.history.sqlite3`，布局中保存引用。服务可读取旧版内嵌历史，下一次保存时自动迁移。数据库写入失败时仍使用加密的内嵌格式。缺少历史文件不影响布局恢复。
- DPAPI 历史需要原 Windows 用户。关闭输出恢复会清除本机保存的历史。任务描述、命令、路径和通知仍是本地元数据，请勿在这些位置填写令牌。
- 升级、回退或迁移前请停止服务并备份整个数据目录。安装版的 `cmux-win update rollback` 只能切换到保留完整且更新公钥相同的上一个原生安装版本，数据不会自动回退。使用更早的安装结构时需要可信的旧版安装包和匹配的数据备份，旧版可能无法读取新的历史引用。

## 验证

完成源码构建后，在 PowerShell 运行以下检查。

```powershell
npm test
cargo test --locked --manifest-path native/service/Cargo.toml
cargo test --locked --manifest-path native/pty/Cargo.toml
cargo test --locked --manifest-path native/desktop/Cargo.toml
cargo test --locked --manifest-path windows/launcher/Cargo.toml
node node_modules/playwright-core/cli.js install --only-shell chromium
$env:CMUX_BROWSER_TEST = '1'
npm run test:integration
```

可用 `npm run test:pty` 单独检查真实终端。浏览器桥接测试模拟宿主 IPC。Windows 安装工作流另行检查 Tauri 的 `--smoke` 模式、工作树隔离、升级和回退。真实 SSH 登录、模型响应、Windows 桌面交互和长期稳定性需在相应环境另行验证。
