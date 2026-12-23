//! CLI and Settings share update policy, signature verification and activation.
use super::*;
use ed25519_dalek::{Signature, VerifyingKey};
use sha2::{Digest, Sha256};
const REPO: &str = "kuun993/cmux-win";
pub(super) fn version(raw: &str) -> Result<[u16; 3]> {
    let mut fields = raw.split('.');
    let mut result = [0; 3];
    for item in &mut result {
        let field = fields.next().context("Expected X.Y.Z")?;
        *item = field.parse()?;
        ensure!(item.to_string() == field, "Expected stable version");
    }
    ensure!(fields.next().is_none(), "Expected X.Y.Z");
    Ok(result)
}
fn verify(key: &str, sums: &[u8], sig: &[u8], name: &str) -> Result<Vec<u8>> {
    let bytes: [u8; 32] = hex::decode(key)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("Invalid update key"))?;
    VerifyingKey::from_bytes(&bytes)?.verify_strict(sums, &Signature::from_slice(sig)?)?;
    ensure!(
        sums.len() >= 64
            && sums[64..] == *format!("  {name}\n").as_bytes()
            && sums[..64]
                .iter()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        "Checksum filename mismatch"
    );
    Ok(hex::decode(&sums[..64])?)
}
async fn fetch(client: &reqwest::Client, url: String, limit: usize) -> Result<Vec<u8>> {
    let mut response = client.get(url).send().await?.error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(part) = response.chunk().await? {
        ensure!(
            bytes.len() + part.len() <= limit,
            "Download exceeds allowed size"
        );
        bytes.extend_from_slice(&part);
    }
    Ok(bytes)
}
fn rollback(p: &Paths, current: &Path) -> Result<String> {
    ensure!(
        fs::read_to_string(current)?.trim() == p.version,
        "Installed version changed"
    );
    let previous = fs::read_to_string(current.with_file_name("previous.txt"))?;
    let prev = previous.trim();
    ensure!(version(prev)? < version(&p.version)?, "No earlier release");
    let old = p.root.with_file_name(prev);
    let info = read_json(old.join("installed.json"))?;
    ensure!(
        p.key.is_some()
            && p.key.as_deref() == info["public_key"].as_str()
            && info["version"] == prev,
        "Incompatible release channel"
    );
    for f in [
        "cmux-win.exe",
        "cmux-pty.exe",
        "cmux-desktop-host.exe",
        "node.exe",
        "worker.mjs",
        "node_modules/playwright-core/cli.js",
        "static/build/runtime.js",
        "static/build/panels.js",
    ] {
        ensure!(old.join(f).is_file(), "Previous installation is incomplete");
    }
    disable(p)?;
    atomic(current, prev.as_bytes())?;
    Ok(format!(
        "Selected {prev}. Automatic updates are off. Stop and reopen cmux-win to switch."
    ))
}
fn disable(p: &Paths) -> Result<()> {
    match fs::remove_file(p.data.join("auto-update.enabled")) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}
fn bin_file(p: &Paths, file: &str) -> PathBuf {
    p.root.with_file_name("bin").join(file)
}
fn channel(p: &Paths) -> &'static str {
    match fs::read_to_string(p.data.join("update-channel.txt")).as_deref() {
        Ok("preview") => "preview",
        _ => "stable",
    }
}
pub fn status(p: &Paths) -> Value {
    let installed = p.key.is_some();
    let active = if installed {
        fs::read_to_string(bin_file(p, "current.txt")).unwrap_or_default()
    } else {
        String::new()
    };
    json!({
        "installed": installed, "version":p.version, "current":active.trim(),
        "install_dir": if installed {p.root.parent()} else {None},
        "channel":channel(p), "manual_only":installed && p.manual_only,
        "automatic":installed && !p.manual_only && p.data.join("auto-update.enabled").is_file(),
        "report":fs::read_to_string(p.data.join("update.log")).unwrap_or_default()
    })
}

// A preview has a separate signed filename, but uses the same three-part
// Windows installation numbering. Never replace a build of equal rank.
fn candidate<'a>(
    releases: &'a [Value],
    installed: &str,
    previews: bool,
) -> Result<Option<&'a str>> {
    let current = version(installed)?;
    Ok(releases
        .iter()
        .filter_map(|info| {
            if info["draft"] != false {
                return None;
            }
            let label = info["tag_name"].as_str()?.strip_prefix('v')?;
            let number = match label.strip_suffix("-preview") {
                Some(n) if previews && info["prerelease"] == true => n,
                None if info["prerelease"] == false => label,
                _ => return None,
            };
            let rank = version(number).ok()?;
            (rank > current).then_some((rank, !label.ends_with("-preview"), label))
        })
        .max()
        .map(|(_, _, label)| label))
}
fn require_active(p: &Paths) -> Result<()> {
    ensure!(
        fs::read_to_string(bin_file(p, "current.txt"))?.trim() == p.version,
        "安装版本已切换，请保存工作、停止服务并重新打开 cmux-win"
    );
    Ok(())
}

fn finish_install(p: &Paths, next: &str, success: bool) -> Result<()> {
    let current = bin_file(p, "current.txt");
    let active = fs::read_to_string(&current)?;
    if active.trim() == next {
        if success {
            return Ok(());
        }
        // Restore only our failed activation. Never overwrite a different selection.
        atomic(&current, p.version.as_bytes())?;
    }
    bail!("安装未成功，请检查已安装版本和安装目录");
}

async fn perform(
    p: &Paths,
    action: &str,
    expected: Option<&str>,
) -> Result<(String, Option<String>)> {
    let client = reqwest::Client::builder()
        .user_agent("cmux-win")
        .https_only(true)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()?;
    let list: Vec<Value> = serde_json::from_slice(
        &fetch(
            &client,
            format!("https://api.github.com/repos/{REPO}/releases?per_page=100"),
            8 * 1024 * 1024,
        )
        .await
        .context("无法查询 GitHub 发布记录，请稍后重试")?,
    )?;
    let Some(label) = candidate(&list, &p.version, channel(p) == "preview")? else {
        ensure!(expected.is_none(), "可用版本已改变，请重新检查更新");
        return Ok((format!("当前通道没有比 {} 更新的版本", p.version), None));
    };
    ensure!(
        expected.is_none_or(|v| v == label),
        "可用版本已改变，请重新检查更新"
    );
    if p.manual_only {
        ensure!(action == "check", "此测试包仅支持手动安装");
        return Ok((
            format!("发现 {label}，请前往发布页手动安装"),
            Some(label.into()),
        ));
    }
    let next = label.strip_suffix("-preview").unwrap_or(label);
    let name = format!("cmux-win-{label}-windows-x64.exe");
    let url = format!("https://github.com/{REPO}/releases/download/v{label}");
    let sums = fetch(&client, format!("{url}/SHA256SUMS"), 256).await?;
    let sig = fetch(&client, format!("{url}/SHA256SUMS.sig"), 64).await?;
    let digest = verify(p.key.as_deref().context("Missing key")?, &sums, &sig, &name)
        .context("更新签名或文件名验证失败")?;
    if action == "check" {
        return Ok((format!("发现可用更新 {label}"), Some(label.into())));
    }
    let dir = tempfile::tempdir_in(&p.data)?;
    let installer = dir.path().join(&name);
    let data = fetch(&client, format!("{url}/{name}"), 256 * 1024 * 1024).await?;
    ensure!(Sha256::digest(&data)[..] == digest, "安装包校验失败");
    fs::write(&installer, data)?;
    if action == "auto" && !p.data.join("auto-update.enabled").is_file() {
        return Ok(("自动更新已关闭".into(), None));
    }
    require_active(p)?;
    let mut cmd = tokio::process::Command::new(installer);
    cmd.args([
        "/VERYSILENT",
        "/SUPPRESSMSGBOXES",
        "/SP-",
        "/NORESTART",
        "/NOCLOSEAPPLICATIONS",
        "/NORESTARTAPPLICATIONS",
    ]);
    let mut dest = std::ffi::OsString::from("/DIR=");
    dest.push(p.root.parent().context("无法找到安装目录")?);
    let result = cmd.arg(dest).status().await?;
    finish_install(p, next, result.success())?;
    Ok((
        format!("已安装 {label}。请保存工作，停止服务后重新打开 cmux-win。"),
        None,
    ))
}
async fn execute(p: &Paths, action: &str, arg: Option<&str>) -> Result<Value> {
    ensure!(p.key.is_some(), "更新需要使用 Windows 安装版");
    let flag = p.data.join("auto-update.enabled");
    let log = p.data.join("update.log");
    if action == "status" {
        return Ok(status(p));
    }
    // Allow cancellation even while an automatic download holds the lock.
    if action == "disable" {
        disable(p)?;
        return Ok(status(p));
    }
    let _lock = acquire(&p.data.join("update.lock"), "更新正在进行，请稍后再试")?;
    require_active(p)?;
    let mut available = None;
    match action {
        "channel" => {
            let choice = arg.context("请选择 stable 或 preview")?;
            ensure!(matches!(choice, "stable" | "preview"), "更新通道无效");
            if channel(p) != choice {
                atomic(&p.data.join("update-channel.txt"), choice.as_bytes())?;
                if log.exists() {
                    fs::remove_file(&log)?;
                }
            }
        }
        "rollback" => atomic(&log, rollback(p, &bin_file(p, "current.txt"))?.as_bytes())?,
        "enable" | "auto" | "check" | "install" => {
            ensure!(
                !p.manual_only || action == "check",
                "此测试包仅支持手动安装，请从官方发布页下载"
            );
            if action == "enable" {
                atomic(&flag, b"")?;
                return Ok(status(p));
            }
            if action == "auto"
                && (!flag.is_file()
                    || log
                        .metadata()
                        .ok()
                        .and_then(|v| v.modified().ok())
                        .and_then(|v| v.elapsed().ok())
                        .is_some_and(|v| v.as_secs() < 86400))
            {
                return Ok(status(p));
            }
            match perform(p, action, arg).await {
                Ok((report, label)) => {
                    atomic(&log, report.as_bytes())?;
                    available = label;
                }
                Err(e) => {
                    let _ = atomic(&log, "更新失败，请重新检查".as_bytes());
                    return Err(e);
                }
            }
        }
        _ => bail!("update enable|disable|status|check|install|rollback|channel stable|preview"),
    }
    let mut view = status(p);
    if let Some(label) = available {
        view["available"] = json!(label);
    }
    Ok(view)
}

pub async fn request(p: &Paths, body: &Value) -> Result<Value> {
    let action = s(body, "action");
    let arg = match action {
        "enable" | "disable" | "check" => None,
        "channel" => Some(s(body, "channel")),
        "install" => {
            let label = s(body, "version");
            ensure!(!label.is_empty(), "请先检查并确认要安装的版本");
            Some(label)
        }
        _ => bail!("未知更新操作"),
    };
    execute(p, action, arg).await
}
pub async fn run(p: &Paths, action: &str, arg: Option<&str>) -> Result<()> {
    let view = execute(p, action, arg).await?;
    println!(
        "cmux-win {}, automatic updates: {}, channel: {}",
        p.version,
        if view["automatic"] == true {
            "on"
        } else {
            "off"
        },
        s(&view, "channel")
    );
    if p.manual_only {
        println!("此测试包仅支持手动安装");
    }
    if !s(&view, "report").is_empty() {
        println!("{}", s(&view, "report"));
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    #[test]
    fn rollback_requires_complete_same_channel_installation() {
        let dir = tempfile::tempdir().unwrap();
        let p = Paths {
            root: dir.path().join("2.0.0"),
            data: dir.path().to_owned(),
            version: "2.0.0".into(),
            key: Some("test-key".into()),
            manual_only: false,
            port: 1234,
        };
        let current = p.data.join("current.txt");
        let prev = p.data.join("1.0.0");
        fs::create_dir(&prev).unwrap();
        fs::write(&current, "2.0.0").unwrap();
        fs::write(p.data.join("previous.txt"), "1.0.0").unwrap();
        fs::write(p.data.join("auto-update.enabled"), "").unwrap();
        let metadata = prev.join("installed.json");
        fs::write(&metadata, br#"{"version":"1.0.0","public_key":"test-key"}"#).unwrap();
        assert!(rollback(&p, &current).is_err());
        for file in [
            "cmux-win.exe",
            "cmux-pty.exe",
            "cmux-desktop-host.exe",
            "worker.mjs",
            "node.exe",
            "node_modules/playwright-core/cli.js",
            "static/build/panels.js",
            "static/build/runtime.js",
        ] {
            let path = prev.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "fixture").unwrap();
        }
        fs::write(&metadata, br#"{"version":"1.0.0","public_key":"other"}"#).unwrap();
        assert!(rollback(&p, &current).is_err());
        assert_eq!(fs::read_to_string(&current).unwrap(), "2.0.0");
        assert!(p.data.join("auto-update.enabled").exists());
        fs::write(&metadata, br#"{"version":"1.0.0","public_key":"test-key"}"#).unwrap();
        rollback(&p, &current).unwrap();
        assert_eq!(fs::read_to_string(&current).unwrap(), "1.0.0");
        assert!(!p.data.join("auto-update.enabled").exists());
    }
    #[test]
    fn channels_require_canonical_tags_and_never_downgrade() {
        let builds = [
            json!({"tag_name":"v2.1.0-preview", "draft":false, "prerelease":true}),
            json!({"tag_name":"v2.0.0", "draft":false, "prerelease":false}),
            json!({"tag_name":"v2.4.0", "draft":true, "prerelease":false}),
            json!({"tag_name":"v3.0.0", "draft":false, "prerelease":true}),
            json!({"tag_name":"v4.0.0-preview", "draft":false, "prerelease":false}),
            json!({"tag_name":"v5.0.0/extra", "draft":false, "prerelease":false}),
            json!({"tag_name":"v1.12.0", "draft":false, "prerelease":false}),
        ];
        assert_eq!(candidate(&builds, "1.9.0", false).unwrap(), Some("2.0.0"));
        assert_eq!(candidate(&builds, "2.0.0", false).unwrap(), None);
        assert_eq!(
            candidate(&builds, "2.0.0", true).unwrap(),
            Some("2.1.0-preview")
        );
        assert_eq!(candidate(&builds, "2.1.0", true).unwrap(), None);
        assert_eq!(candidate(&[], "1.0.0", true).unwrap(), None);
    }
    fn installed(dir: &Path) -> Paths {
        fs::create_dir_all(dir.join("bin")).unwrap();
        fs::write(dir.join("bin/current.txt"), "1.0.0").unwrap();
        Paths {
            root: dir.join("1.0.0"),
            data: dir.to_owned(),
            version: "1.0.0".into(),
            key: Some("test".into()),
            manual_only: false,
            port: 1234,
        }
    }
    #[test]
    fn restore_only_failed_activation_and_never_clobber_another_install() {
        let dir = tempfile::tempdir().unwrap();
        let p = installed(dir.path());
        let current = bin_file(&p, "current.txt");
        fs::write(&current, "1.0.1").unwrap();
        assert!(finish_install(&p, "1.0.1", false).is_err());
        require_active(&p).unwrap();
        fs::write(&current, "1.0.2").unwrap();
        assert!(finish_install(&p, "1.0.1", false).is_err());
        assert!(finish_install(&p, "1.0.1", true).is_err());
        assert_eq!(fs::read_to_string(current).unwrap(), "1.0.2");
        finish_install(&p, "1.0.2", true).unwrap();
    }
    #[tokio::test]
    async fn settings_and_cli_share_opt_in_and_isolate_manual_builds() {
        let dir = tempfile::tempdir().unwrap();
        let mut p = installed(dir.path());
        assert_eq!(status(&p)["automatic"], false);
        assert_eq!(status(&p)["channel"], "stable");
        request(&p, &json!({"action":"channel","channel":"preview"}))
            .await
            .unwrap();
        assert_eq!(status(&p)["channel"], "preview");
        for invalid in [
            json!({"action":"channel","channel":"other"}),
            json!({"action":"auto"}),
            json!({"action":"rollback"}),
            json!({"action":"install"}),
        ] {
            assert!(request(&p, &invalid).await.is_err());
        }
        execute(&p, "enable", None).await.unwrap();
        assert_eq!(status(&p)["automatic"], true);
        let lock = acquire(&p.data.join("update.lock"), "test").unwrap();
        assert!(execute(&p, "channel", Some("stable")).await.is_err());
        request(&p, &json!({"action":"disable"})).await.unwrap();
        assert_eq!(status(&p)["automatic"], false);
        drop(lock);
        p.manual_only = true;
        assert!(request(&p, &json!({"action":"enable"})).await.is_err());
        assert!(
            request(&p, &json!({"action":"install","version":"2.0.0"}))
                .await
                .is_err()
        );
        assert_eq!(status(&p)["automatic"], false);
        assert!(!p.data.join("auto-update.enabled").exists());
        p.key = None;
        assert_eq!(status(&p)["installed"], false);
        assert!(execute(&p, "check", None).await.is_err());
    }
    #[test]
    fn stable_versions_only() {
        for bad in [
            "v1.2.3",
            "01.1.1",
            "1.2.3-rc",
            "1.65536.0",
            "1.0.1/",
            "1.1",
            "+1.0.0",
        ] {
            assert!(version(bad).is_err())
        }
        assert!(version("1.12.0").unwrap() > version("1.9.0").unwrap());
    }
    #[test]
    fn signed_filename_and_bytes() {
        let key = SigningKey::from_bytes(&[3; 32]);
        let pk = hex::encode(key.verifying_key().as_bytes());
        let sums = format!("{}  setup.exe\n", "a".repeat(64));
        let sig = key.sign(sums.as_bytes()).to_bytes();
        assert!(verify(&pk, sums.as_bytes(), &sig, "setup.exe").is_ok());
        assert!(verify(&pk, sums.as_bytes(), &sig, "other.exe").is_err());
        assert!(verify(&pk, sums.to_uppercase().as_bytes(), &sig, "setup.exe").is_err());
    }
}
