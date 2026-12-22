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

- 程序按版本安装在 `%LOCALAPPDATA%\Programs\cmux-win\<版本号>`，同级 `bin` 加入用户 PATH。
- 配置、工作区、模板和日志保存在 `%LOCALAPPDATA%\cmux-win`，升级及卸载均保留此目录。令牌文件沿用配置路径。
- 源码版默认使用仓库根目录，可用 `CMUX_WIN_DATA_DIR` 指定其他目录。迁移时先保存工作，运行 `npm start -- stop`，备份源码版和安装版的数据目录。安装版首次启动前按需复制配置、模板和工作区文件。需要历史时请一起复制 `state.json`、`state.backup` 和 `state.history.sqlite3`，并使用原 Windows 用户解密。启用前核对本机路径和任务记录。

## 升级

自动升级**默认关闭**，以下命令仅适用于安装版。

| 命令 | 用途 |
|---|---|
| `cmux-win update status` | 查看已安装版本、自动升级开关和最近结果 |
| `cmux-win update check` | 仅检查有签名的更新信息，不下载安装包 |
| `cmux-win update install` | 手动安装一次经验证的新版本 |
| `cmux-win update enable` | 开启后在启动时后台检查，每天最多一次 |
| `cmux-win update disable` | 关闭自动检查，尚未启动安装程序的自动更新也会取消 |

更新程序仅检查 `kuun993/cmux-win` 公开的正式版。它先用安装包内固定的 Ed25519 公钥验证 `SHA256SUMS` 的签名，再核对带版本号的完整文件名和下载内容的 SHA-256。跳过草稿、预发布、同版本和降级。网络或验证失败时当前程序继续运行，结果可查数据目录的 `update.log`。

新版本装入独立目录，运行环境检查通过后才切换启动入口。已打开的窗口和服务继续运行原版本。可用 `cmux-win --version` 和 `cmux status` 分别检查已安装版本和运行版本。请先保存工作并关闭窗口，执行 `cmux-win stop`，再打开应用。

**回退版本**需要保留完整的上一个原生安装目录，且更新公钥相同。先备份整个数据目录，运行 `cmux-win update rollback`，再停止服务并重新打开。回退只切换启动入口并关闭自动更新，数据文件保持当前版本。若旧版安装目录结构不同或文件缺失，请使用可信的旧版安装包和对应的数据备份。旧版可能无法读取 SQLite 中的历史。

## 运行检查

安装版从资源管理器右键菜单或 `cmux-win --folder "D:\Source Code"` 打开项目。通过 `cmux doctor` 和 `cmux resources` 查看本机环境与服务状态。PR 运行器会用真实 WebView2 检查首页、托盘和快捷键，并在相同源码、相同测试密钥下构建两个版本演练升级与回退。

Windows 安装测试还会创建 20 个临时 Git 工作树，检查 CMD 输出与端口隔离并记录工作区激活 API 的 p95。常规 CI 只执行一轮。长稳检查须使用独立、空白的 Windows 测试实例，在源码目录运行 `node windows/soak.ts --port 18791 --count 20 --hours 72`，端口按实际配置填写。脚本每分钟检查一次，输出服务内存和回执，结束后移除测试工作树。使用手动任务，不调用付费模型。数据目录会保留已收尾的测试记录。激活 API 耗时不包含界面绘制。

## 构建与发布

在干净的 Windows x64 源码目录准备 Git、Node.js 24 x64、Rust stable MSVC、Visual C++ Build Tools 和 Windows SDK。执行以下命令可生成两个共用临时更新公钥的未签名预览包，用于升级与回退测试。

```powershell
node --test tests/delivery.test.ts
node windows/build.ts v0.0.2 --preview --test-upgrade
```

构建脚本按 npm 和 Cargo 锁文件构建前端、后台任务程序、主服务、桌面宿主、终端和启动器，下载便携式 Inno Setup 并核对固定的 SHA-256。新测试包位于 `dist`，旧测试包位于 `dist/previous`。[Windows 工作流](../.github/workflows/windows-delivery.yml) 在 PR 和合并队列中构建，在干净的 Windows 运行器上静默安装，验证无窗口启动、两个 CLI 入口、浏览器打开与快照、静态文件、服务重启、卸载及数据保留。测试包无法验签正式版更新。

首次获准发布前，维护者需完成以下准备。

1. 保护版本标签，将 Actions 的 `windows-release` 环境限制为获准发布的标签和维护者。
2. 离线生成 Ed25519 密钥。把 32 字节私钥种子的 64 位小写十六进制值存入**环境密钥** `CMUX_UPDATE_PRIVATE_KEY`，公钥原始字节按相同编码存入**仓库变量** `CMUX_UPDATE_PUBLIC_KEY`。跨版本保持公钥稳定，换钥需手动安装可信版本。
3. 在 `windows-release` 设置环境密钥 `CMUX_AUTHENTICODE_PFX`（受信任代码签名证书 PFX 的 Base64）与 `CMUX_AUTHENTICODE_PASSWORD`。仅在允许导出和托管密钥的情况下使用此流程。硬件或云签名需另接签名服务。发布任务先签名安装包并核对签名、时间戳与证书，再计算安装包哈希。签名材料缺失或验证失败时停止发布。
4. 获得发布授权后，在已审阅提交上推送受保护的 `vX.Y.Z` 标签，每段为 0–65535，禁止前导零。只有主仓库的受保护版本标签推送会触发独立的发布任务。该任务为已通过测试的安装包校验清单签名，并创建包含安装包、`SHA256SUMS`、`SHA256SUMS.sig` 的 Release。PR 和分支推送均不会发布。
