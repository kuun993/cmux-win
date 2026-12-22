# Windows x64 installation and releases

English | [简体中文](delivery.zh-CN.md)

## Install

When a stable version is available, download `cmux-win-X.Y.Z-windows-x64.exe` from the [project releases](https://github.com/kuun993/cmux-win/releases). Compare the result of `Get-FileHash .\cmux-win-X.Y.Z-windows-x64.exe -Algorithm SHA256` with `SHA256SUMS`. For a first installation, obtain the installer from a trusted release. Check the publisher in Windows file properties. Stable builds require an Authenticode signature and timestamp. PR previews are unsigned.

Run the installer as the current user on Windows 10 1809+ or Windows 11 x64. The package includes the Rust service, CLI, ConPTY helper and Tauri host, along with the UI, Node.js 24, `playwright-core` and a compiled TypeScript worker for tasks, files and browser automation. Use WebView2 or Edge for the window. The browser, Codex CLI and optional shells are separate prerequisites for their respective features.

Open **cmux-win** from Start. In a **new terminal** try the following.

```powershell
cmux-win --version
cmux status
cmux-win cli list
cmux browser --help
```

`cmux-win` opens the window and starts the service on demand. Closing a window leaves the service running. Save your work before using `cmux-win stop`, which ends terminal processes.

- On first install, choose the program folder and whether to create a desktop shortcut. Setup defaults to `%LOCALAPPDATA%\Programs\cmux-win`, stores each version in its own folder and adds the sibling `bin` to the user PATH.
- Data stays in `%LOCALAPPDATA%\cmux-win`. Back up this entire directory before upgrading. To move to another drive, stop the service, uninstall **keeping your data**, then install in the new folder. Maintenance uses the original installation directory.
- A source checkout uses its own directory unless you set `CMUX_WIN_DATA_DIR`. To migrate, save your work and stop the source service with `npm start -- stop`. Back up both data directories. Before the first installed launch, copy the desired settings, templates and workspace files. Keep `state.json`, `state.backup` and `state.history.sqlite3` together for saved scrollback. The original Windows user must decrypt that history. Review any local paths and task records before reuse.

## Repair and uninstall

Save your work, close the window and run `cmux-win stop`. Run the same installer again to repair missing files. To uninstall, search Start for **Uninstall cmux-win**, use Windows Settings → Apps, or run `unins000.exe` in the installation directory. Data is kept by default. Interactive removal offers a separate confirmation before clearing application data. Leave it disabled to retain settings, sessions and history. Silent uninstall always preserves data.

## Updates

To upgrade from preview 0.0.1 or 0.0.2, back up your data, save your work, stop the previous service and run the new installer manually. Those builds use disposable update keys. After restarting, compare `cmux-win --version` and `cmux status`.

Open **配置 → 版本与更新** for the install path, versions, update channel and last check. Stable is the default. Preview also considers preview releases. Switching back to stable never downgrades. Disposable test builds can check for published releases and direct you to the downloads page. Signed builds verify the manifest and ask you to confirm the selected version before installation.

Automatic updates are **off by default**. Only installed copies support these commands.

| Command | Effect |
|---|---|
| `cmux-win update status` | Show the installed version, opt-in and latest result |
| `cmux-win update check` | Check for updates without downloading an installer |
| `cmux-win update channel preview` | Include previews. Use `cmux-win update channel stable` to switch back |
| `cmux-win update install` | Install a verified newer release once |
| `cmux-win update enable` | Check in the background on launch, at most once per day |
| `cmux-win update disable` | Stop automatic checks and cancel an automatic download before setup starts |

The updater selects newer builds from the official repository. Before installation it checks the chosen version again, verifies the Ed25519 signature of `SHA256SUMS` using the embedded key, then checks the exact filename including its channel and the downloaded SHA-256 digest. A failed runtime check leaves the previous version active. See `update.log` in the data directory.

Setup installs into a separate version directory and checks the new runtime before switching launchers. Running windows and services keep using the old version until restarted. Compare `cmux-win --version` and `cmux status` to see the installed and running versions. Save your work, close the windows, run `cmux-win stop` and reopen the app.

**Rollback** requires a complete, earlier native installation with the same update public key. Back up the entire data directory first. Run `cmux-win update rollback`, then stop and reopen the app. This switches the launcher and disables automatic updates. It leaves user data at its current version. For older installation layouts or an unavailable previous version, reinstall a trusted earlier package and use a matching backup. Older readers may skip history stored in SQLite.

## Windows checks

Open a folder from Explorer or run `cmux-win --folder "D:\Source Code"`. Check `cmux doctor` and `cmux resources`. Installer CI checks the WebView2 home screen, tray and hotkey. It also rehearses upgrade and rollback using two versions built from the same source with a shared disposable key.

CI runs one round of CMD checks across 20 temporary Git worktrees. For an extended test, run `node windows/soak.ts --port 18791 --count 20 --hours 72` against an empty disposable Windows instance with Git installed. Adjust the port as needed. The script checks isolation every minute, reports service memory and activation API p95, and removes its temporary trees. Archived test records remain in the data directory. This uses manual tasks without paid models. API timing excludes UI rendering.

## Build and release

Use a clean Windows x64 checkout with Git, Node.js 24 x64, stable Rust MSVC, Visual C++ Build Tools and the Windows SDK. These commands build two unsigned previews with a shared disposable key for upgrade and rollback tests.

```powershell
node --test tests/delivery.test.ts
node windows/build.ts v0.0.4 --preview --test-upgrade
```

The builder checks SHA-256 digests for Inno Setup and its Simplified Chinese translation. Use the main installer under `dist`. Never distribute the old and deliberately incomplete fixtures in `dist/previous` or `dist/broken`. The [Windows workflow](../.github/workflows/windows-delivery.yml) also verifies the published 0.0.1 artifact before testing migration, a custom path with Chinese characters, repair, shortcut targets, uninstall registration, data retention and rollback.

Before the first authorized release, maintainers must configure the following.

1. Protect release tags and restrict the `windows-release` Actions environment to approved release tags and maintainers.
2. Generate an Ed25519 signing key offline. Store the raw 32-byte private seed as 64 lowercase hex digits in the **environment secret** `CMUX_UPDATE_PRIVATE_KEY`. Set the raw public key in the **repository variable** `CMUX_UPDATE_PUBLIC_KEY` using the same encoding. Keep the public key stable across releases. Key replacement requires a trusted manual installation.
3. Set `CMUX_AUTHENTICODE_PFX` (a Base64-encoded trusted code-signing PFX) and `CMUX_AUTHENTICODE_PASSWORD` as `windows-release` environment secrets where your certificate policy allows this method. Hardware or managed keys need their corresponding signing service. Publishing requires verified timestamp and publisher signatures on the installer before checksumming. Missing signing material stops publication.
4. Push a protected `vX.Y.Z` (stable) or `vX.Y.Z-preview` (prerelease) tag on the reviewed commit only when authorized to publish. Both channels share a numeric Windows version. Increment it for every release, for example `v1.0.1-preview` followed by `v1.0.2`. The preview filename and signature include `-preview`. Each numeric component must be 0–65535 with no leading zeroes. The separate publish job runs only for protected tag pushes in the canonical repository. It signs the tested artifact's checksum and creates a release containing the installer, `SHA256SUMS` and `SHA256SUMS.sig`. PRs and branch pushes never publish.
