# Windows 桌面宿主

`cmux-desktop-host.exe` 用 Tauri 2 和 WebView2 打开已经启动的本机工作台。启动器负责启动服务和选择端口。关闭窗口会注销全局快捷键、移除托盘图标并退出宿主，服务和终端继续运行。工作台内的“停止服务”仍是单独的操作。

## 构建和运行

在仓库根目录使用 Windows x64、Rust 1.92 或更高版本的 MSVC 工具链、Windows SDK 和 WebView2 运行时。开发环境先执行 `npm ci --ignore-scripts` 和 `npm run build`，再通过项目启动器启动服务。以下示例假定服务端口是 18791，版本是 0.9.0。

```powershell
cargo build --release --locked --manifest-path native/desktop/Cargo.toml
$hostExe = 'native/desktop/target/release/cmux-desktop-host.exe'
$url = 'http://127.0.0.1:18791/?v=0.9.0'
Start-Process -FilePath $hostExe -ArgumentList $url
```

安装包由 `windows/build.ts` 构建，该脚本指定了独立的输出目录。宿主和安装器的开始菜单快捷方式共用通知标识 `com.cmuxwin.desktop`。通知的实际展示受 Windows 通知设置影响。

## 窗口和权限

- 原生标题栏跟随工作台的深浅主题，保留 Windows 拖动、双击最大化、贴靠和窗口按钮。工作台仍支持原来的拖动区域。宿主关闭 Tauri 的文件拖放拦截，保留页面已有的 HTML5 文件拖入。
- 在“诊断”中可收起到托盘，双击图标或使用菜单恢复窗口。只有用户勾选时才注册 Ctrl+Alt+M。通知点击也会尝试恢复窗口。
- 入口只接受 `http://127.0.0.1:<port>/?v=X.Y.Z`。主窗口只允许该完整地址的导航，拒绝新窗口。每次启动通过 [Tauri 权限配置](https://v2.tauri.app/security/capabilities/) 将唯一的 `desktop` 命令限定在当前服务来源和工作台 WebView。
- [WebView2 初始化脚本可能在子框架执行](https://docs.rs/tauri/2/tauri/webview/struct.WebviewWindowBuilder.html#method.initialization_script)。因此 `bridge.js` 只在地址匹配的顶层文档创建 `window.cmuxDesktop.api`。Rust 再核对窗口、完整页面地址和本次启动的随机值。预览 iframe 需要保留 `sandbox` 且不能设置 `allow-same-origin`。外部浏览器只接收 HTTP 和 HTTPS 链接。
- 宿主信任启动器指定的本机工作台。它不验证监听该端口的进程身份，也不向页面开放通用文件系统或命令执行接口。

## 验证

```powershell
cargo test --locked --manifest-path native/desktop/Cargo.toml
cargo clippy --locked --manifest-path native/desktop/Cargo.toml --all-targets -- -D warnings
node --test tests/delivery-bridge.test.ts
```

Rust 单元测试覆盖启动参数和链接策略。浏览器测试依赖已构建的前端、playwright-core 和 Chromium，用模拟 IPC 检查工作台渲染、目录按钮、托盘、快捷键、文件拖入和预览隔离。

在可运行 GUI 的 Windows 环境中，使用没有活动工作区的测试服务，并确保 Ctrl+Alt+M 空闲。沿用上述 `$hostExe` 和 `$url` 运行原生冒烟测试。

```powershell
$result = Start-Process -FilePath $hostExe -ArgumentList '--smoke', $url -Wait -PassThru
if ($result.ExitCode -ne 0) { throw "Desktop smoke failed ($($result.ExitCode))" }
```

`--smoke` 在页面完成布局后检查首次启动面板、预览隔离和真实 IPC 响应，注册并注销快捷键，创建托盘图标，确认窗口隐藏和恢复，然后关闭窗口。成功退出码为 0，参数错误为 2，30 秒超时为 124，其他非零值表示失败。安装包测试 `windows/smoke.ts` 另行核对服务 PID 和就绪状态。目录选择框、外部浏览器、实际按键唤起和系统通知展示仍需 Windows 交互验收。
