# Windows 运行组件与迁移

[中文首页](../README.zh-CN.md) · [English overview](../README.md) · [Windows 构建与发布](delivery.zh-CN.md)

## 从源码运行

安装版包含构建产物。从 Git 检出后，在仓库根目录使用 Node.js 24 和 Python 3.11 或更高版本准备前端和服务。

```powershell
npm ci --ignore-scripts
npm run build
python -m pip install aiohttp pywinpty pywebview playwright
python launch.py
```

使用自动化浏览器还需要 Microsoft Edge 或 Playwright Chromium。修改 TypeScript 或 React 后重新运行 npm run build。编译结果在 static/build 下，安装脚本只复制两个入口和依赖许可文件。安装后的运行阶段无需安装 Node.js 或 Rust 工具链，Agent CLI 自身的依赖另计。

要在源码目录使用 Rust 组件，先保存工作并停止该目录启动的后台服务。准备 stable Rust MSVC、Visual C++ Build Tools、Windows SDK 和 WebView2，在 PowerShell 执行以下命令。两条 cargo 命令各自使用项目内的锁文件。

```powershell
cargo build --release --locked --manifest-path native/pty/Cargo.toml
cargo build --release --locked --manifest-path native/desktop/Cargo.toml
Copy-Item native/pty/target/release/cmux-pty.exe .
Copy-Item native/desktop/target/release/cmux-desktop-host.exe .
python launch.py
python launch.py cli status
```

status 的 pty_backend 字段标明当前后台选择的终端实现。后台进程在关闭窗口后继续运行。更换后端时先保存工作，再执行 python launch.py stop，所有本机终端都会结束。

## 选择运行方式

| 环境变量 | 默认行为 | 可选值 |
|---|---|---|
| CMUX_WIN_WINDOW | 有宿主时优先启动 Tauri。自动启动失败后尝试 pywebview，再尝试 Edge | tauri 强制使用新宿主，webview 使用旧窗口，edge 使用 Edge |
| CMUX_WIN_PTY | 查找应用目录下的 cmux-pty.exe，缺失时使用 pywinpty | rust 强制使用新后端，winpty 使用兼容后端 |

终端启动失败会显示错误。服务不会自动换后端重放用户指令。显式选择 tauri 可直接观察宿主启动失败。安装版也使用相同的环境变量，将上述 python launch.py 换成 cmux-win 即可。

## 进程与数据

```mermaid
flowchart LR
    UI["WebView2 · React / TypeScript / JS"] <-->|"桌面操作"| Desktop["Tauri 或 pywebview"]
    UI <-->|"本机 HTTP / WebSocket"| API["Python 工作区服务"]
    CLI["cmux CLI"] <-->|"本机 HTTP"| API
    API <-->|"每终端独立管道"| PTY["Rust / ConPTY"]
    PTY --> Shell["Shell · WSL · OpenSSH · Agent"]
    API --> Browser["Playwright"]
    API --> JSON["布局、任务和配置 JSON"]
    API --> History["可选加密历史 SQLite"]
```

- [桌面宿主](../native/desktop/README.md)只给启动地址的顶层窗口提供桌面接口。原生窗口支持系统贴靠和托盘。快速预览使用受限 iframe。依赖完整浏览器权限的站点可用自动化浏览器。
- 每个 Rust 终端使用独立进程。服务用标准输入管道传递启动参数、键盘输入和尺寸，输出管道先传进程 ID，再传终端数据。Windows 作业对象负责清理该终端所属的进程。请避免在任务终端内启动需要独立于终端长期存活的后台服务。
- 服务每个终端最多预读 64 个输出块。切换或关闭连接会丢弃已经过期的输入。现有工作区 API、SSH、文件操作、任务调度、Playwright 和 CLI 继续由 Python 提供。
- state.json、state.backup 和 tasks.json 继续用于布局与任务恢复。终端输出恢复默认关闭。启用后，Windows DPAPI 加密的输出写入 state.history.sqlite3，布局只存引用。新版本读取旧版内嵌历史，下一次保存时自动迁移。数据库写入失败时仍使用加密的旧格式。缺少历史文件不影响布局恢复。
- 升级、回退或迁移前停止服务并备份整个数据目录。旧版无法读取新格式的历史引用。DPAPI 历史需要原 Windows 用户。关闭输出恢复会清除本机已保存的历史，项目文件、任务描述、路径和通知仍按原规则管理。

## 验证

```powershell
npm test
cargo test --locked --manifest-path native/pty/Cargo.toml
cargo test --locked --manifest-path native/desktop/Cargo.toml
cargo build --locked --manifest-path native/pty/Cargo.toml
python -m playwright install --only-shell chromium
$env:CMUX_WIN_BROWSER_TEST = '1'
python -m unittest discover -s tests -v
python native/desktop/tests/bridge.py
```

真实终端回归使用临时 Git 仓库和 20 个独立工作树验证端口与输出隔离。浏览器桥接测试模拟宿主 IPC。Windows 打包任务还会运行真实 Tauri 宿主的 --smoke 模式、兼容窗口、安装升级与回退。核对运行记录时应区分页面渲染、激活接口时延、真实模型响应及长稳测试。

可用 python -m windows.bench_snapshot 对照布局写入成本。脚本固定 20 个标签，每个使用 32 KiB 随机数据模拟不变的加密历史，预热 10 次后统计 50 次保存。JSON 大小不含 SQLite 数据库，耗时不含真实 DPAPI 加密和界面绘制。
