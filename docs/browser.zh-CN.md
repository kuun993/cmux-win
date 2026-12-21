# 浏览器自动化

[English](browser.md)

在**运行 cmux-win 的 Windows 电脑**里执行 `cmux browser`。桌面工作台的「浏览器 → 自动化」会显示本机 CLI 和开发任务正在使用的页面。服务按需启动独立的无头 Edge 或 Chromium。每次 `open` 都创建临时上下文，Cookie 和存储相互隔离，不会连接已有的 Edge 用户配置。

## 安装与启动

先启动 cmux-win。Windows 安装包已包含 Playwright，优先调用已安装的 Microsoft Edge。如果 Edge 不可用，请用运行服务的 Windows 账号安装 Chromium。默认安装目录下的 PowerShell 命令如下。

```powershell
& "$env:LOCALAPPDATA\Programs\cmux-win\$(cmux-win --version)\python.exe" -m playwright install chromium
```

从源码运行时，先安装[项目基础依赖](../README.zh-CN.md)，再用启动服务的 Python 执行以下命令。后文示例中的 `cmux` 可替换为 `python cli.py` 或 `python launch.py cli`。

```powershell
python -m pip install playwright==1.66.1
python -m playwright install chromium  # Windows 已装 Edge 时可省略
python launch.py
```

## 观看与接管

1. 在侧栏打开「浏览器」，选本机或已配置的远端服务器，输入端口或 HTTP(S) 地址，点击「新开」。选择远端服务器时只能预览其 localhost 端口。工作台发现的端口也可直接点击预览。
2. 本机执行 `cmux browser open localhost:5173`，或由开发任务打开页面。面板会自动显示新页面。多个页面可按 `surface` 切换。工作台通过 WebView2 定期显示 Playwright 的视口画面和最近几次操作名称。画面可能略有延迟，可展开面板或选择「原始大小」。
3. 点击「人工接管」，在画面中点击、滚动或输入。中文可用底部输入框发送。接管后，新的 CLI 操作会被拒绝，已经发出的操作可能继续完成。新任务不会切走正在接管的页面。
4. 点击「恢复自动化」后，CLI 可继续操作同一页面。接管期间被拒绝的命令需要重新执行。「停止」会关闭选定页面和临时上下文，中断待执行的浏览器操作。右上角的关闭按钮仅收起面板。

「快速预览」仍使用独立的 iframe，与自动化页面不共享登录状态。工作台的控制接口只接受本机同源的指定操作，不能提交 JavaScript。原有 `eval` 命令仅供受信任的本机 CLI 使用。SSH 转发仅承载开发页面的网络流量。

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

在源码目录做真实浏览器回归时，可在 PowerShell 设置 `$env:CMUX_WIN_BROWSER_TEST = '1'` 后运行 `python -m unittest -v tests.test_browser`。测试使用临时本机页面和模拟的端口分配响应，覆盖跨进程命令、面板显示、接管、恢复和停止。真实 SSH 连接与 Windows WebView2 需要在目标机器另行验证。
