# Windows x64 installation and releases

English | [简体中文](delivery.zh-CN.md)

## Install

Download `cmux-win-X.Y.Z-windows-x64.exe` from the [project releases](https://github.com/kuun993/cmux-win/releases). Compare the result of `Get-FileHash .\cmux-win-X.Y.Z-windows-x64.exe -Algorithm SHA256` with `SHA256SUMS`. For a first installation, obtain the installer from a trusted release. Check the publisher in Windows file properties. Stable builds require an Authenticode signature and timestamp. PR previews are unsigned.

Run the installer as the current user on Windows 10 1809+ or Windows 11 x64. It includes the Tauri desktop, Rust terminal helper, compiled TypeScript and React assets, CPython, pywinpty, pywebview, Playwright and its driver, the static UI and both CLI commands. Use WebView2 or Edge for the window. The browser, Codex CLI and optional shells are separate prerequisites for their respective features.

Open **cmux-win** from Start. In a **new terminal** try the following.

```powershell
cmux-win --version
cmux status
cmux-win cli list
cmux browser --help
```

`cmux-win` opens the window and starts the service on demand. Closing a window leaves the service running. Save your work before using `cmux-win stop`, which ends terminal processes.

- Installed files live in `%LOCALAPPDATA%\Programs\cmux-win\<version>`. The installer adds the sibling `bin` directory to the user PATH.
- Settings, workspaces, templates and logs live in `%LOCALAPPDATA%\cmux-win`. Updating and uninstalling preserve this directory. The configured token file stays in its original location.
- A source checkout still uses its own directory. To migrate, stop the source service and copy your chosen `config.json`, `state.json` and `templates.json` into the data directory before first launch. Review paths and avoid running both copies on the same port.

## Updates

Automatic updates are **off by default**. Only installed copies support these commands.

| Command | Effect |
|---|---|
| `cmux-win update status` | Show the installed version, opt-in and latest result |
| `cmux-win update check` | Check signed metadata without downloading an installer |
| `cmux-win update install` | Install a verified newer release once |
| `cmux-win update enable` | Check in the background on launch, at most once per day |
| `cmux-win update disable` | Stop automatic checks and cancel an automatic download before setup starts |

The updater checks the public stable release of `kuun993/cmux-win`. It verifies the Ed25519 signature of `SHA256SUMS` using the embedded key, then checks the exact versioned filename and the downloaded SHA-256 digest. It skips drafts, previews, the current version and downgrades. Network or verification failures leave the running copy untouched. See `update.log` in the data directory.

Setup installs into a separate version directory and checks the new runtime before switching the launchers. It never requests a forced shutdown or reboot. Existing windows and servers keep running. When convenient, close windows, save work, run `cmux-win stop` and open the app again. Compare `cmux-win --version` with `cmux status` to distinguish installed and running versions. To roll back, back up the data directory, run `cmux-win update rollback`, then stop and reopen the app. This disables automatic updates and selects the previous installed version with the same update key. Data files remain unchanged. If no version is available, reinstall a trusted earlier release. Old versions remain on disk until uninstall.

## Windows checks

Open a folder from Explorer or run `cmux-win --folder "D:\Source Code"`. Check `cmux doctor` and `cmux resources`. Installer CI checks the WebView2 home screen, tray and hotkey. It also rehearses upgrade and rollback using two versions built from the same source with a shared disposable key.

CI runs one round of CMD checks across 20 temporary Git worktrees. For an extended test, run `python windows/soak.py --port 18791 --count 20 --hours 72` against an empty disposable Windows instance with Git installed. Adjust the port as needed. The script checks isolation every minute, reports service memory and activation API p95, and removes its temporary trees. Archived test records remain in the data directory. This uses manual tasks without paid models. API timing excludes UI rendering.

## Build and release

From a clean Windows x64 checkout with Git, Node.js 24, stable Rust MSVC, Visual C++ build tools, the Windows SDK, CPython 3.13 x64, pip and the .NET Framework 4.x compiler, build a test installer with a disposable update key.

```powershell
python -m pip install --require-hashes --only-binary=":all:" -r windows/build-requirements.txt -r windows/sign-requirements.txt
python -m unittest discover -s tests -p test_delivery.py -v
python -m windows.build v0.0.0 --preview
```

The builder uses the npm and Cargo lockfiles to build the UI and both native programs. It downloads hash-pinned CPython and portable Inno Setup and verifies dependency hashes. Output goes to `dist`. The [Windows workflow](../.github/workflows/windows-delivery.yml) builds on PRs and merge groups, installs silently on a fresh runner and tests startup without a visible window, both CLI entry points, browser navigation and snapshot, static files, service restart, uninstall and data preservation. Preview packages cannot authenticate production updates.

Before the first authorized release, maintainers must configure the following.

1. Protect release tags and restrict the `windows-release` Actions environment to approved release tags and maintainers.
2. Generate an Ed25519 signing key offline. Store the raw 32-byte private seed as 64 lowercase hex digits in the **environment secret** `CMUX_UPDATE_PRIVATE_KEY`. Set the raw public key in the **repository variable** `CMUX_UPDATE_PUBLIC_KEY` using the same encoding. Keep the public key stable across releases. Key replacement requires a trusted manual installation.
3. Set `CMUX_AUTHENTICODE_PFX` (a Base64-encoded trusted code-signing PFX) and `CMUX_AUTHENTICODE_PASSWORD` as `windows-release` environment secrets where your certificate policy allows this method. Hardware or managed keys need their corresponding signing service. Publishing requires verified timestamp and publisher signatures on the installer before checksumming. Missing signing material stops publication.
4. Push a protected `vX.Y.Z` tag on the reviewed commit only when authorized to publish. Each numeric component must be 0–65535 with no leading zeroes. The separate publish job runs only for protected tag pushes in the canonical repository. It signs the tested artifact's checksum and creates a release containing the installer, `SHA256SUMS` and `SHA256SUMS.sig`. PRs and branch pushes never publish.
