# Browser automation

[简体中文](browser.zh-CN.md)

Run `cmux browser` from a **Windows terminal on the machine running cmux-win**. The service starts a separate headless browser on demand. Each `open` creates a temporary context with its own cookies and storage. It leaves the desktop preview and your existing Edge profile alone.

## Setup

Start cmux-win first. The Windows package includes Playwright and tries the installed Microsoft Edge first. If Edge is unavailable, install Chromium once under the same Windows account. For the default installation, use PowerShell.

```powershell
& "$env:LOCALAPPDATA\Programs\cmux-win\$(cmux-win --version)\python.exe" -m playwright install chromium
```

For a source checkout, install the [regular dependencies](../README.md) and run the following commands with the Python interpreter that starts the service. Replace `cmux` in the examples with `python cli.py` or `python launch.py cli`.

```powershell
python -m pip install playwright==1.66.1
python -m playwright install chromium  # optional on Windows with Edge
python launch.py
```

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

Without `--surface`, actions target the most recently opened page still available. You can also use `cmux browser surface:1 snapshot`. Refresh references after navigation or UI changes. The server closes the browser after the last surface closes, and drops all surfaces on restart. Treat the service as local to a trusted user. Other local processes can control the same pages. Avoid secrets in shell commands, snapshots and screenshots.

## Remote localhost

A plain localhost URL points at Windows. Add `--remote` to use the currently selected server or `--profile ID` to select a configured server for that navigation.

```powershell
cmux browser open --remote http://localhost:5173/
cmux browser goto --profile demo http://localhost:5173/details
```

The CLI asks `/api/port-forward` for a local port and keeps the path, query and fragment. The server needs a working file-service tunnel or SSH forwarding setup. Same-origin HTTP and WebSocket requests traverse this port. An absolute URL pointing to another port needs its own forwarding setup. HTTPS still requires a valid certificate for the rewritten hostname. The resulting `127.0.0.1` URL only works on the local machine.

To run the optional real-browser regression in a source checkout, set `$env:CMUX_WIN_BROWSER_TEST = '1'` in PowerShell and run `python -m unittest -v tests.test_browser`. It uses a temporary local page and a simulated port allocation response.
