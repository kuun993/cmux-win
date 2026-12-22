# Windows x64 安装与版本发布

[English](delivery.md) | 简体中文

## 安装

正式版可用后，可在[项目发布页](https://github.com/kuun993/cmux-win/releases)下载 `cmux-win-X.Y.Z-windows-x64.exe`，用 `Get-FileHash .\cmux-win-X.Y.Z-windows-x64.exe -Algorithm SHA256` 对照 `SHA256SUMS`。首次安装前核对来源并通过文件属性的数字签名页检查发布者。正式发布流程要求 Authenticode 签名和时间戳。PR 测试包没有发布者签名。

支持 Windows 10 1809 及以上版本和 Windows 11 x64。直接以当前用户运行安装程序，包内含 Rust 本机服务、CLI、ConPTY 终端和 Tauri 桌面宿主，以及界面资源、Node.js 24、`playwright-core` 和处理任务、文件及浏览器自动化的 TypeScript 构建产物。图形窗口使用 WebView2 或 Edge。浏览器、Codex CLI 和其他可选 Shell 按需另装。

从开始菜单打开 **cmux-win**，在**新开的终端**中验证。

```powershell
cmux-win --version
cmux status
cmux-win cli list
cmux browser --help
```

运行 `cmux-win` 会按需启动服务并打开窗口。关闭窗口后后台服务仍会运行。`cmux-win stop` 会结束终端进程，执行前请先保存工作。

- 首次安装时选择程序目录和是否创建桌面快捷方式。默认安装目录为 `%LOCALAPPDATA%\Programs\cmux-win`，每个版本使用独立子目录。安装程序把同级 `bin` 加入用户 PATH。
- 数据目录固定为 `%LOCALAPPDATA%\cmux-win`。升级前请备份整个目录。要换盘，先停止服务、卸载并**保留数据**，再选择新目录安装。已有安装只允许在原目录维护。
- 源码版默认使用仓库根目录，可用 `CMUX_WIN_DATA_DIR` 指定其他目录。迁移时先保存工作，运行 `npm start -- stop`，备份源码版和安装版的数据目录。安装版首次启动前按需复制配置、模板和工作区文件。需要历史时请一起复制 `state.json`、`state.backup` 和 `state.history.sqlite3`，并使用原 Windows 用户解密。启用前核对本机路径和任务记录。

## 修复与卸载

保存工作、关闭窗口并运行 `cmux-win stop`。再次运行同版本安装包可修复缺失文件。也可从开始菜单搜索“卸载 cmux-win”，在 Windows 设置的已安装应用中卸载，或运行安装目录内的 `unins000.exe`。卸载默认保留数据，交互卸载时可另行确认清除应用数据。需要保留工作区、历史或配置时请勿选择清除。静默卸载始终保留数据。

## 升级

从 `0.0.1` 或 `0.0.2` 预览包升级，请备份数据、保存当前工作并停止旧服务，手动运行新版安装包。旧版的临时公钥无法验证后续正式发布。升级后检查 `cmux-win --version` 和 `cmux status`，两者应指向同一版本。

在 **配置 → 版本与更新** 中查看安装目录、运行版本和上次检查结果。默认使用稳定版通道。选择预览版通道会同时考虑签名预览和稳定版，切回稳定版不会降级。临时密钥测试包可以检查公开发布记录，安装需前往项目发布页。签名包会在检查时验证更新清单，点击“下载并安装”后还需要确认目标版本。

自动更新**默认关闭**。以下命令仅适用于安装版。

| 命令 | 用途 |
|---|---|
| `cmux-win update status` | 查看已安装版本、自动升级开关和最近结果 |
| `cmux-win update check` | 检查所选通道的更新，不下载安装包 |
| `cmux-win update channel preview` | 包含预览版，使用 `cmux-win update channel stable` 切回稳定版 |
| `cmux-win update install` | 手动安装一次经验证的新版本 |
| `cmux-win update enable` | 开启后在启动时后台检查，每天最多一次 |
| `cmux-win update disable` | 关闭自动检查，尚未启动安装程序的自动更新也会取消 |

内置安装仅接受官方仓库中更高版本的签名包。安装前验证 `SHA256SUMS` 的 Ed25519 签名、包含通道的完整文件名和下载内容的 SHA-256。安装前会再次核对用户确认的版本。安装程序在切换入口前先检查新组件，检查失败可继续使用原版本。结果记录在数据目录的 `update.log`。

新版本装入独立目录，运行环境检查通过后才切换启动入口。已打开的窗口和服务继续运行原版本。可用 `cmux-win --version` 和 `cmux status` 分别检查已安装版本和运行版本。请先保存工作并关闭窗口，执行 `cmux-win stop`，再打开应用。

**回退版本**需要保留完整的上一个原生安装目录，且更新公钥相同。先备份整个数据目录，运行 `cmux-win update rollback`，再停止服务并重新打开。回退只切换启动入口并关闭自动更新，数据文件保持当前版本。若旧版安装目录结构不同或文件缺失，请使用可信的旧版安装包和对应的数据备份。旧版可能无法读取 SQLite 中的历史。

## 运行检查

安装版从资源管理器右键菜单或 `cmux-win --folder "D:\Source Code"` 打开项目。通过 `cmux doctor` 和 `cmux resources` 查看本机环境与服务状态。PR 运行器会用真实 WebView2 检查首页、托盘和快捷键，并在相同源码、相同测试密钥下构建两个版本演练升级与回退。

Windows 安装测试还会创建 20 个临时 Git 工作树，检查 CMD 输出与端口隔离并记录工作区激活 API 的 p95。常规 CI 只执行一轮。长稳检查须使用独立、空白的 Windows 测试实例，在源码目录运行 `node windows/soak.ts --port 18791 --count 20 --hours 72`，端口按实际配置填写。脚本每分钟检查一次，输出服务内存和回执，结束后移除测试工作树。使用手动任务，不调用付费模型。数据目录会保留已收尾的测试记录。激活 API 耗时不包含界面绘制。

## 构建与发布

在干净的 Windows x64 源码目录准备 Git、Node.js 24 x64、Rust stable MSVC、Visual C++ Build Tools 和 Windows SDK。执行以下命令可生成两个共用临时更新公钥的未签名预览包，用于升级与回退测试。

```powershell
node --test tests/delivery.test.ts
node windows/build.ts v0.0.3 --preview --test-upgrade
```

构建脚本核对 Inno Setup 及简体中文语言文件的 SHA-256。主安装包位于 `dist`，`dist/previous` 和 `dist/broken` 下的测试包分别模拟旧版和缺少关键组件的失败升级，请勿分发。PR 的 [Windows 测试](../.github/workflows/windows-delivery.yml) 还会校验并安装已发布的 `0.0.1`，检查旧版升级、中文自定义路径、修复、快捷方式、卸载注册项、数据保留和回滚。

首次获准发布前，维护者需完成以下准备。

1. 保护版本标签，将 Actions 的 `windows-release` 环境限制为获准发布的标签和维护者。
2. 离线生成 Ed25519 密钥。把 32 字节私钥种子的 64 位小写十六进制值存入**环境密钥** `CMUX_UPDATE_PRIVATE_KEY`，公钥原始字节按相同编码存入**仓库变量** `CMUX_UPDATE_PUBLIC_KEY`。跨版本保持公钥稳定，换钥需手动安装可信版本。
3. 在 `windows-release` 设置环境密钥 `CMUX_AUTHENTICODE_PFX`（受信任代码签名证书 PFX 的 Base64）与 `CMUX_AUTHENTICODE_PASSWORD`。仅在允许导出和托管密钥的情况下使用此流程。硬件或云签名需另接签名服务。发布任务先签名安装包并核对签名、时间戳与证书，再计算安装包哈希。签名材料缺失或验证失败时停止发布。
4. 获得发布授权后，在已审阅提交上推送受保护的稳定版标签 `vX.Y.Z` 或预览版标签 `vX.Y.Z-preview`。两个通道共享 Windows 目录编号，每次发布都要递增数字版本，例如 `v1.0.1-preview` 后发布 `v1.0.2`。预览版文件名和签名均包含 `-preview`，发布时标记为预发布。每段为 0–65535，禁止前导零。只有主仓库的受保护版本标签推送会触发独立的发布任务。该任务为已通过测试的安装包校验清单签名，并创建包含安装包、`SHA256SUMS`、`SHA256SUMS.sig` 的 Release。PR 和分支推送均不会发布。
