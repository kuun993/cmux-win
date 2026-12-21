//! Stable-channel updates keep the original signed checksum format.
use super::*;
use ed25519_dalek::{Signature, VerifyingKey};
use sha2::{Digest, Sha256};
const REPO: &str = "kuun993/cmux-win";
fn version(raw: &str) -> Result<[u16; 3]> {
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
async fn perform(p: &Paths, action: &str) -> Result<String> {
    let current = p.root.with_file_name("bin").join("current.txt");
    if action == "rollback" {
        return rollback(p, &current);
    }
    let client = reqwest::Client::builder()
        .user_agent("cmux-win")
        .https_only(true)
        .timeout(Duration::from_secs(120))
        .build()?;
    let info: Value = serde_json::from_slice(
        &fetch(
            &client,
            format!("https://api.github.com/repos/{REPO}/releases/latest"),
            1024 * 1024,
        )
        .await?,
    )?;
    if info["draft"] != false || info["prerelease"] != false {
        return Ok("No stable release".into());
    }
    let tag = s(&info, "tag_name");
    let next = tag.strip_prefix('v').context("Invalid release")?;
    if version(next)? <= version(&p.version)? {
        return Ok(format!("Up to date ({})", p.version));
    }
    let name = format!("cmux-win-{next}-windows-x64.exe");
    let url = format!("https://github.com/{REPO}/releases/download/{tag}");
    let sums = fetch(&client, format!("{url}/SHA256SUMS"), 256).await?;
    let sig = fetch(&client, format!("{url}/SHA256SUMS.sig"), 64).await?;
    let digest = verify(p.key.as_deref().context("Missing key")?, &sums, &sig, &name)?;
    if action == "check" {
        return Ok(format!("Available: {next}"));
    }
    let dir = tempfile::tempdir_in(&p.data)?;
    let installer = dir.path().join(&name);
    let data = fetch(&client, format!("{url}/{name}"), 256 * 1024 * 1024).await?;
    ensure!(
        Sha256::digest(&data)[..] == digest,
        "Invalid installer checksum"
    );
    fs::write(&installer, data)?;
    if action == "auto" && !p.data.join("auto-update.enabled").is_file() {
        return Ok("Automatic updates disabled".into());
    }
    ensure!(
        fs::read_to_string(&current)?.trim() == p.version,
        "Installed version changed"
    );
    ensure!(
        Command::new(installer)
            .args([
                "/VERYSILENT",
                "/SUPPRESSMSGBOXES",
                "/SP-",
                "/NORESTART",
                "/NOCLOSEAPPLICATIONS",
                "/NORESTARTAPPLICATIONS"
            ])
            .status()?
            .success()
            && fs::read_to_string(&current)?.trim() == next,
        "Unable to activate version"
    );
    Ok(format!(
        "Installed {next}. Stop and reopen cmux-win to switch."
    ))
}
pub async fn run(p: &Paths, action: &str) -> Result<()> {
    ensure!(p.key.is_some(), "Updates require the Windows installer");
    let flag = p.data.join("auto-update.enabled");
    let log = p.data.join("update.log");
    match action {
        "enable" => atomic(&flag, b"")?,
        "disable" => disable(p)?,
        "status" => {}
        "auto" | "check" | "install" | "rollback" => {
            let file = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(p.data.join("update.lock"))?;
            file.try_lock().context("Update in progress")?;
            if action == "auto"
                && (!flag.is_file()
                    || log
                        .metadata()
                        .and_then(|v| v.modified())
                        .ok()
                        .and_then(|v| v.elapsed().ok())
                        .is_some_and(|v| v.as_secs() < 86400))
            {
                return Ok(());
            }
            let result = perform(p, action).await;
            atomic(
                &log,
                result.as_deref().unwrap_or("Update failed").as_bytes(),
            )?;
            println!("{}", result?);
            return Ok(());
        }
        _ => bail!("update enable|disable|status|check|install|rollback"),
    }
    println!(
        "cmux-win {}, automatic updates: {}",
        p.version,
        if flag.is_file() { "on" } else { "off" }
    );
    if let Ok(report) = fs::read_to_string(log) {
        println!("{report}")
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
