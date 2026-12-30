# 浏览器自动化

[English](browser.md)

在**运行 cmux-win 的 Windows 电脑**里执行 `cmux browser`。桌面工作台的「浏览器 → 自动化」会显示本机 CLI 和开发任务正在使用的页面。服务按需启动独立的无头 Edge 或 Chromium。每次 `open` 都创建临时上下文，Cookie 和存储相互隔离，不会连接已有的 Edge 用户配置。

## 安装与启动

先启动 cmux-win。Windows 安装包随附 Node.js 24 和 `playwright-core`，自动化优先使用已安装的 Microsoft Edge。若需 Chromium，请使用运行服务的 Windows 账号安装。使用默认安装目录时，在 PowerShell 执行以下命令。

```powershell
$app = "$env:LOCALAPPDATA\Programs\cmux-win\$(cmux-win --version)"
& "$app\node.exe" "$app\node_modules\playwright-core\cli.js" install chromium
```

从源码运行时按[源码构建说明](../README.zh-CN.md#从源码运行)启动。如果没有 Edge，可执行 `node node_modules/playwright-core/cli.js install chromium`。服务启动后，后文的 `cmux browser` 可替换为 `npm --silent start -- cli browser`。

## 观看与接管

1. 在侧栏打开「浏览器」，选本机或已配置的远端服务器，输入端口或 HTTP(S) 地址，点击「新开」。选择远端服务器时只能预览其 localhost 端口。工作台发现的端口也可直接点击预览。
2. 本机执行 `cmux browser open localhost:5173`，或由开发任务打开页面。面板会自动显示新页面。多个页面可按 `surface` 切换。工作台通过 WebView2 定期显示 Playwright 的视口画面和最近几次操作名称。画面可能略有延迟，可展开面板或选择「原始大小」。
3. 点击「人工接管」，在画面中点击、滚动或输入。中文可用底部输入框发送。接管后，新的 CLI 操作会被拒绝，已经发出的操作可能继续完成。新任务不会切走正在接管的页面。
4. 点击「恢复自动化」后，CLI 可继续操作同一页面。接管期间被拒绝的命令需要重新执行。「停止」会关闭选定页面和临时上下文，中断待执行的浏览器操作。右上角的关闭按钮仅收起面板。

点击终端里的 `http://localhost:5173/` 或顶部检测到的端口，工作台会在内置浏览器中预览。本机终端和本机任务直接访问 Windows 本机端口，远端 Codex 和 SSH 标签通过各自绑定的服务器转发端口。若链接只显示标题，请先确认目标网址。远端文件需要先通过网页提供。

「快速预览」和「自动化」的端口位置会跟随当前标签或分屏。要在内置浏览器查看本机服务，选择「本机」并输入端口号即可。在 PowerShell 里手动运行 `ssh` 时，请手动选择对应服务器。切换终端会重置端口位置，已打开的页面保持不变。

「本机打开」使用 Windows 默认浏览器。输入框有内容时打开指定地址，留空时打开当前自动化页面跳转后的网址。远端端口会先转发，已转发的页面会复用本机地址。自动化可继续运行，登录状态独立，可能需要重新登录。

「快速预览」仍使用独立的 iframe，与自动化页面不共享登录状态。工作台的控制接口只接受本机同源的指定操作，不能提交 JavaScript。原有 `eval` 命令仅供受信任的本机 CLI 使用。SSH 转发仅承载开发页面的网络流量。

## 通过 Codex 预览

服务器只配置了 Codex 时，在「快速预览」或「自动化」里选择服务器，输入 `8000` 或 `http://127.0.0.1:8000/path`，核对服务器和端口后点击「启动预览」。已配置文件服务时优先使用文件服务，其次是 SSH。这两种方式连接失败时不会自动在远端执行命令。

每条浏览器连接都通过独立认证的 Codex App Server 连接，用 `command/exec` 运行固定的临时 Node.js 转发程序。它只连接指定端口，按远端现有权限运行，不创建模型对话，也不修改沙箱设置。远端需要能直接运行 `node`，并支持流式命令。这里的 `127.0.0.1` 属于 Codex 执行命令的环境，可能是容器或 WSL。提示拒绝连接时，请确认网页服务在该环境监听。提示权限受限时，请使用已授权的文件服务或 SSH。

刷新「快速预览」会复用转发，关闭面板或关闭对应自动化页面会释放各自的转发。在系统浏览器打开输入的地址会单独建立转发。本机程序也可访问临时回环端口。连续 10 分钟无连接后端口自动释放，单条连接最长 30 分钟，输出上限 128 MiB。过期后重新打开即可。命令行转发仍需配置文件服务或 SSH。

## 验收页面

以下示例假设 Windows 本机的 5173 端口已有开发服务。命令成功时输出 JSON，失败时返回非零退出码并向标准错误输出原因。多个 Agent 共用服务时，请显式传入 `open` 返回的 `surface`。

```powershell
$page = cmux browser open http://localhost:5173/ | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw '页面打开失败' }
$id = $page.surface
try {
    cmux browser snapshot --surface $id
    cmux browser eval --surface $id 'document.title'
    cmux browser screenshot --surface $id --out page.png --full-page
} finally {
    cmux browser close --surface $id
}
```

`open` 返回 HTTP 状态码 `http_status`、地址、标题和 `ready_state`。HTTP 状态码大于等于 400 时导航失败。`snapshot` 还会返回页面的无障碍树。动态页面应等待目标内容出现再抓快照，仅凭文档加载完成无法判断业务操作是否成功。

| 操作 | 示例 |
| --- | --- |
| 填写并点击 | 先执行 `cmux browser fill '#name' '张三'`。如果最新快照中按钮标为 `[ref=e4]`，执行 `cmux browser click '@e4'` |
| 验证变化 | `cmux browser wait --text '保存成功'`、`cmux browser wait --selector '#success'`、`cmux browser snapshot` |
| 执行 JavaScript | `cmux browser eval 'document.body.innerText'` 在 `result` 中返回可用 JSON 表示的结果 |
| 保留会话跳转 | `cmux browser goto http://localhost:5173/details`、`reload`、`back`、`forward`、`url` |
| 保存 PNG | `cmux browser screenshot --out page.png` 按命令行当前目录保存。省略 `--out` 时使用临时文件，结果的 `path` 为绝对路径 |
| 页面管理 | `cmux browser list`、`cmux browser close --surface surface:1`、`cmux browser --help` |

省略 `--surface` 时，默认操作 CLI 创建且仍打开的最新页面。要操作工作台或任务创建的页面，请先执行 `cmux browser list`，再显式传入页面 ID。例如 `cmux browser surface:1 snapshot` 中的 `surface:1` 需替换为实际 ID。导航或界面变化后请重新抓取引用。关闭最后一个页面会释放浏览器，重启服务会清空所有自动化页面。请仅在受信任的本机环境使用，其他本机进程也能操作这些页面。避免在命令、快照和截图中留下敏感信息。

## 访问远端 localhost

普通 localhost 地址指向 Windows 本机。加 `--remote` 可使用当前所选服务器，加 `--profile ID` 可为本次导航指定已配置的服务器。

```powershell
cmux browser open --remote http://localhost:5173/
cmux browser goto --profile demo http://localhost:5173/details
```

CLI 通过 `/api/port-forward` 取得本机端口，保留路径、查询参数和片段。服务器需要可用的文件服务隧道或 SSH 转发配置。同源 HTTP 和 WebSocket 请求经过该端口。页面写死了其他端口的绝对地址时，需要单独处理转发。HTTPS 的证书也需要匹配改写后的主机名。返回的 `127.0.0.1` 地址仅供本机访问。

在源码目录构建前端和本机服务后，运行 `node node_modules/playwright-core/cli.js install --only-shell chromium`。在 PowerShell 设置 `$env:CMUX_BROWSER_TEST = '1'` 后运行 `npm run test:integration`。真实 SSH 连接与 Windows WebView2 需在目标机器另行验证。
