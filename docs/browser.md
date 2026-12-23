# Browser automation

[简体中文](browser.zh-CN.md)

Run `cmux browser` from a **Windows terminal on the machine running cmux-win**. The desktop browser panel displays pages opened by the local CLI and development tasks. The service starts a separate headless Edge or Chromium browser on demand. Each `open` creates a temporary context with its own cookies and storage. Your regular Edge profile stays separate.

## Setup

Start cmux-win first. The Windows package bundles Node.js 24 and `playwright-core`. Browser automation tries the installed Microsoft Edge first. If you need Chromium, install it under the Windows account that runs the service. For the default installation, run these commands in PowerShell.

```powershell
$app = "$env:LOCALAPPDATA\Programs\cmux-win\$(cmux-win --version)"
& "$app\node.exe" "$app\node_modules\playwright-core\cli.js" install chromium
```

For a source checkout, follow the [source build instructions](../README.md#run-from-source). Install Chromium with `node node_modules/playwright-core/cli.js install chromium` if Edge is unavailable. With the service running, use `npm --silent start -- cli browser` in place of `cmux browser` in the examples below.

## Watch and take over

1. Open **浏览器 → 自动化** in the sidebar. Choose the local computer or a configured server, enter a port or HTTP(S) address, then choose **新开**. A server selection accepts only localhost addresses and ports. You can also open a detected port directly from the workbench.
2. Run `cmux browser open localhost:5173` locally or let a task open a page. The panel displays the new page automatically. Select a `surface` to switch pages. The WebView2 desktop periodically displays the Playwright viewport and recent action names. Allow for a short delay. Expand the panel or choose **原始大小** for full resolution.
3. Choose **人工接管** to click, scroll, paste or type in the image. Use the text field at the bottom for IME input. This blocks subsequent CLI actions. An in-flight action may finish. A new task leaves the selected page in place during takeover.
4. Choose **恢复自动化** to let the CLI continue on the same page. Reissue any rejected commands. **停止** closes the selected page and its temporary context, interrupting pending browser operations. The close button in the upper right only hides the panel.

Click a link such as `http://localhost:5173/` or a detected port above the terminal to open the built-in browser. Local shells and tasks connect directly to the Windows port. Remote Codex and SSH tabs forward the port through their own server. For labeled links, confirm the destination first. To preview a remote file, serve it over HTTP(S).

The port selector in **快速预览** and **自动化** follows the focused tab or pane. Choose **本机** and enter a port to preview a local site inside the app. If you ran `ssh` manually in PowerShell, select the corresponding server yourself. Changing terminals resets the selector and leaves open pages intact.

**本机打开** opens the address you entered in your default Windows browser. Leave the field empty to open the current automation page's URL after redirects. Remote ports are forwarded as needed. An existing preview reuses its forwarded address. Automation continues independently, and you may need to sign in again in your browser.

**快速预览** keeps the separate iframe preview with its own sign-in state. The panel API accepts a limited set of local same-origin operations and cannot submit JavaScript. Only trusted local CLI processes can use `eval`. SSH forwarding carries the development site's traffic.

## Check a page

The example assumes a development server on Windows port 5173. Commands print JSON. A failed command returns a nonzero exit code and writes an error to stderr. Use the returned `surface` when multiple agents share the service.

```powershell
$page = cmux browser open http://localhost:5173/ | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Page failed to open' }
$id = $page.surface
try {
    cmux browser snapshot --surface $id
    cmux browser eval --surface $id 'document.title'
    cmux browser screenshot --surface $id --out page.png --full-page
} finally {
    cmux browser close --surface $id
}
```

`open` returns the HTTP status (`http_status`), URL, title and `ready_state`. A navigation with HTTP status 400 or greater fails. `snapshot` includes the accessibility tree. For a dynamic page, wait for the expected content before taking the snapshot. A completed document load alone does not verify an application result.

| Task | Example |
| --- | --- |
| Find and operate a control | `cmux browser fill '#name' 'Taylor'`, then `cmux browser click '@e4'` for a button marked `[ref=e4]` in the latest snapshot |
| Verify a change | `cmux browser wait --text 'Saved'`, `cmux browser wait --selector '#success'`, `cmux browser snapshot` |
| Use JavaScript | `cmux browser eval 'document.body.innerText'` returns a JSON-compatible `result` |
| Navigate in the same context | `cmux browser goto http://localhost:5173/details`, `reload`, `back`, `forward`, `url` |
| Save a PNG | `cmux browser screenshot --out page.png` writes relative to the CLI working directory. Omit `--out` for a temporary file. The response contains the absolute `path`. |
| Manage pages | `cmux browser list`, `cmux browser close --surface surface:1`, `cmux browser --help` |

Without `--surface`, actions target the most recent CLI-created page still open. For a task or desktop page, use `cmux browser list` and specify its ID explicitly. For example, replace `surface:1` in `cmux browser surface:1 snapshot` with the actual ID. Refresh references after navigation or UI changes. The server closes the browser after the last surface closes, and drops all surfaces on restart. Treat the service as local to a trusted user. Other local processes can control the same pages. Avoid secrets in shell commands, snapshots and screenshots.

## Remote localhost

A plain localhost URL points at Windows. Add `--remote` to use the currently selected server or `--profile ID` to select a configured server for that navigation.

```powershell
cmux browser open --remote http://localhost:5173/
cmux browser goto --profile demo http://localhost:5173/details
```

The CLI asks `/api/port-forward` for a local port and keeps the path, query and fragment. The server needs a working file-service tunnel or SSH forwarding setup. Same-origin HTTP and WebSocket requests traverse this port. An absolute URL pointing to another port needs its own forwarding setup. HTTPS still requires a valid certificate for the rewritten hostname. The resulting `127.0.0.1` URL only works on the local machine.

For local browser regression tests, build the service and UI, then run `node node_modules/playwright-core/cli.js install --only-shell chromium`. In PowerShell set `$env:CMUX_BROWSER_TEST = '1'` and run `npm run test:integration`. Test real SSH connections and Windows WebView2 separately on the target machine.
