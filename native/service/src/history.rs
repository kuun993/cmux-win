//! Protect terminal output independently of the workspace layout. Saved
//! commands are encrypted on Windows, both per workspace and per shell.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use regex::Regex;
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::LazyLock};

pub const RAW_LIMIT: usize = 128 * 1024;
pub static ANSI: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]P_X^][^\x1b\x07]*(?:\x07|\x1b\\|$)|[@-_])").unwrap()
});
fn plain(raw: &[u8]) -> String {
    let raw = &raw[raw.len().saturating_sub(RAW_LIMIT)..];
    let mut text = ANSI
        .replace_all(&String::from_utf8_lossy(raw), "")
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    text.retain(|c| matches!(c, '\n' | '\t') || !c.is_control());
    if let Some((idx, _)) = text.char_indices().rev().nth(32767) {
        text.drain(..idx);
    }
    text
}
#[cfg(windows)]
fn protect(data: &[u8], decrypt: bool) -> Option<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{CRYPT_INTEGER_BLOB, CryptProtectData, CryptUnprotectData},
    };
    let src = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into().ok()?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut dest = CRYPT_INTEGER_BLOB::default();
    // SAFETY: the input buffer lives for the call. DPAPI allocates the result
    // with LocalAlloc, so copy it into Rust ownership before calling LocalFree.
    unsafe {
        let ok = if decrypt {
            CryptUnprotectData(&src, null_mut(), null(), null(), null(), 1, &mut dest)
        } else {
            CryptProtectData(&src, null(), null(), null(), null(), 1, &mut dest)
        };
        if ok == 0 || dest.pbData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(dest.pbData, dest.cbData as usize).to_vec();
        LocalFree(dest.pbData.cast());
        Some(bytes)
    }
}
#[cfg(not(windows))]
fn protect(_: &[u8], _: bool) -> Option<Vec<u8>> {
    None
}

// Scripts need lossless storage, separate from sanitized terminal output.
fn command_path(data: &Path, shell: &str) -> Result<PathBuf> {
    ensure!(
        matches!(shell, "powershell" | "cmd" | "gitbash" | "wsl"),
        "无效的终端类型"
    );
    Ok(data.join(format!("last-command-{shell}.dat")))
}

fn command_bytes(bytes: &[u8], decrypt: bool) -> Result<Vec<u8>> {
    #[cfg(windows)]
    return protect(bytes, decrypt).context(if decrypt {
        "无法解密命令"
    } else {
        "无法加密命令"
    });
    #[cfg(not(windows))]
    {
        let _ = decrypt;
        Ok(bytes.to_vec())
    }
}

pub fn encode_launcher(spec: &Value) -> Result<String> {
    // Keep just the launch inputs. The current workspace name is authoritative.
    let launch = json!({
        "command": spec["command"], "shell_profile": spec["shell_profile"],
        "local_cwd": spec["local_cwd"], "wsl_distro": spec["wsl_distro"]
    });
    Ok(STANDARD.encode(command_bytes(&serde_json::to_vec(&launch)?, false)?))
}

pub fn decode_launcher(text: &str) -> Result<Value> {
    let bytes = command_bytes(&STANDARD.decode(text)?, true)?;
    let launch: Value = serde_json::from_slice(&bytes)?;
    ensure!(!s(&launch, "command").trim().is_empty(), "保存的命令无效");
    Ok(launch)
}

pub fn remember_command(data: &Path, shell: &str, command: &str) -> Result<()> {
    let path = command_path(data, shell)?;
    let bytes = command_bytes(command.as_bytes(), false)?;
    // atomic writes through a private NamedTempFile (0600 on Unix).
    atomic(&path, &bytes)
}

pub fn last_command(data: &Path, shell: &str) -> Result<String> {
    let bytes = match fs::read(command_path(data, shell)?) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(e) => return Err(e.into()),
    };
    Ok(String::from_utf8(command_bytes(&bytes, true)?)?)
}

pub fn forget_command(data: &Path, shell: &str) -> Result<()> {
    match fs::remove_file(command_path(data, shell)?) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

pub fn encode(raw: &[u8]) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    protect(plain(raw).as_bytes(), false).map(|v| STANDARD.encode(v))
}
pub fn decode(text: &str) -> Option<Vec<u8>> {
    if text.is_empty() || text.len() > 256 * 1024 {
        return None;
    }
    let bytes = protect(&STANDARD.decode(text).ok()?, true)?;
    Some((plain(&bytes).replace('\n', "\r\n") + "\r\n").into_bytes())
}
fn key(id: &str, body: &str) -> String {
    let mut h = Sha256::new();
    h.update(id);
    h.update([0]);
    h.update(body);
    hex::encode(h.finalize())
}
fn valid_layout(v: &Value) -> bool {
    if v.is_null() {
        return true;
    }
    match s(v, "type") {
        "leaf" => {
            v["tabs"]
                .as_array()
                .is_some_and(|a| a.iter().all(Value::is_string))
                && (v["active"].is_null() || v["active"].is_i64())
        }
        "split" => valid_layout(&v["a"]) && valid_layout(&v["b"]),
        _ => false,
    }
}
fn valid(v: &Value) -> bool {
    v["workspaces"].as_array().is_some_and(|a| {
        a.iter()
            .all(|w| w["id"].is_string() && valid_layout(&w["layout"]))
    }) && (v["terminals"].is_null()
        || v["terminals"]
            .as_object()
            .is_some_and(|m| m.values().all(|v| v["spec"].is_object())))
        && (v["notifications"].is_null()
            || v["notifications"]
                .as_array()
                .is_some_and(|a| a.iter().all(Value::is_object)))
}
fn database(path: &Path) -> Result<Connection> {
    let db = Connection::open(path.with_extension("history.sqlite3"))?;
    db.busy_timeout(Duration::from_millis(100))?;
    Ok(db)
}
fn stage(path: &Path, value: &mut Value) -> Result<()> {
    let Some(terms) = value["terminals"].as_object_mut() else {
        return Ok(());
    };
    if !terms.values().any(|t| t["history"].is_string()) {
        return Ok(());
    }
    let mut db = database(path)?;
    let tx = db.transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS history(key TEXT PRIMARY KEY,body TEXT NOT NULL)",
    )?;
    let mut keys = vec![];
    for (tid, t) in terms.iter() {
        if let Some(body) = t["history"].as_str() {
            let k = key(tid, body);
            if !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM history WHERE key=?)",
                [&k],
                |r| r.get::<_, bool>(0),
            )? {
                tx.execute(
                    "INSERT INTO history(key,body) VALUES(?,?)",
                    [k.as_str(), body],
                )?;
            }
            keys.push((tid.clone(), k));
        }
    }
    tx.commit()?;
    for (tid, k) in keys {
        let rec = &mut terms[&tid];
        rec.as_object_mut().unwrap().remove("history");
        rec["history_ref"] = json!(k);
    }
    Ok(())
}
fn prune(path: &Path, current: &Value, backup: &Value) -> Result<()> {
    if !path.with_extension("history.sqlite3").is_file() {
        return Ok(());
    }
    let mut keep = HashSet::new();
    for v in [current, backup] {
        if let Some(terms) = v["terminals"].as_object() {
            for t in terms.values() {
                keep.insert(s(t, "history_ref"));
            }
        }
    }
    let db = database(path)?;
    db.execute_batch("PRAGMA secure_delete=ON")?;
    let mut stmt = db.prepare("SELECT key FROM history")?;
    let keys: Vec<String> = stmt
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for k in keys {
        if !keep.contains(k.as_str()) {
            db.execute("DELETE FROM history WHERE key=?", [k])?;
        }
    }
    Ok(())
}
pub fn read(path: &Path, history: bool) -> (Value, String) {
    let mut note = String::new();
    let mut state = read_json(path)
        .ok()
        .filter(valid)
        .or_else(|| {
            let v = read_json(path.with_extension("backup")).ok().filter(valid);
            if v.is_some() {
                note = "已从上一次有效快照恢复。".into();
            } else if path.exists() {
                note = "会话文件损坏，已保留原文件。".into();
                let _ = fs::rename(
                    path,
                    path.with_file_name(format!("state.{}.json", id("invalid"))),
                );
            }
            v
        })
        .unwrap_or_default();
    if history && let Some(terms) = state["terminals"].as_object_mut() {
        let db = path
            .with_extension("history.sqlite3")
            .is_file()
            .then(|| database(path).ok())
            .flatten();
        for (tid, rec) in terms {
            if let Some(k) = rec["history_ref"].as_str() {
                let blob = db.as_ref().and_then(|db| {
                    db.query_row("SELECT body FROM history WHERE key=?", [k], |r| {
                        r.get::<_, String>(0)
                    })
                    .ok()
                });
                if let Some(body) = blob.filter(|body| key(tid, body) == k) {
                    rec["history"] = json!(body);
                } else if !note.contains("历史") {
                    note.push_str("部分加密历史不可用，已保留布局。")
                }
            }
        }
    }
    (state, note)
}
pub fn save(path: &Path, mut state: Value) -> Result<()> {
    let backup = path.with_extension("backup");
    let previous = match fs::read(path)
        .ok()
        .and_then(|v| Some((serde_json::from_slice::<Value>(&v).ok().filter(valid)?, v)))
    {
        Some((prev, bytes)) => {
            atomic(&backup, &bytes)?;
            prev
        }
        None => read_json(&backup).unwrap_or_default(),
    };
    // On SQLite failure, leave encrypted bodies inline for legacy readers.
    if let Err(e) = stage(path, &mut state) {
        eprintln!("History storage unavailable: {e}")
    }
    atomic(path, &serde_json::to_vec(&state)?)?;
    let _ = prune(path, &state, &previous);
    Ok(())
}
fn clear_snapshot(file: &Path) -> Result<()> {
    if !file.try_exists()? {
        return Ok(());
    }
    let mut v = read_json(file)?;
    ensure!(v.is_object(), "会话记录损坏");
    if v["terminals"].is_null() {
        return Ok(());
    }
    let terms = v["terminals"].as_object_mut().context("终端记录损坏")?;
    let mut changed = false;
    for t in terms.values_mut() {
        let obj = t.as_object_mut().context("终端记录损坏")?;
        changed |= obj.remove("history_ref").is_some();
        changed |= obj.remove("history").is_some();
    }
    if changed {
        atomic(file, &serde_json::to_vec(&v)?)?;
    }
    Ok(())
}
pub fn clear(path: &Path) -> Result<()> {
    // Try each store even if another snapshot is unreadable.
    let mut result = clear_snapshot(path).and(clear_snapshot(&path.with_extension("backup")));
    for ext in ["sqlite3", "sqlite3-shm", "sqlite3-wal", "sqlite3-journal"] {
        let file = path.with_extension(format!("history.{ext}"));
        if let Err(e) = fs::remove_file(file)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            result = result.and(Err(e.into()));
        }
    }
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remember_only_the_last_script_for_each_shell() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let script = "  cd '项目 目录'\nkimi resume\n";
        remember_command(dir, "powershell", "old").unwrap();
        remember_command(dir, "powershell", script).unwrap();
        assert_eq!(last_command(dir, "powershell").unwrap(), script);
        assert_eq!(last_command(dir, "cmd").unwrap(), "");
        assert!(last_command(dir, "../other").is_err());
        let file = command_path(dir, "powershell").unwrap();
        #[cfg(windows)]
        assert_ne!(fs::read(&file).unwrap(), script.as_bytes());
        forget_command(dir, "powershell").unwrap();
        assert!(!file.exists());
        assert_eq!(last_command(dir, "powershell").unwrap(), "");
    }

    #[test]
    fn clearing_reports_unreadable_snapshots_and_still_removes_other_history() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("state.json");
        let backup = path.with_extension("backup");
        let db = path.with_extension("history.sqlite3");
        fs::write(&path, "invalid snapshot").unwrap();
        fs::write(
            &backup,
            r#"{"terminals":{"t":{"history":"cipher","history_ref":"ref","spec":{}}}}"#,
        )
        .unwrap();
        fs::write(&db, "placeholder").unwrap();
        assert!(clear(&path).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "invalid snapshot");
        assert_eq!(
            read_json(&backup).unwrap()["terminals"]["t"],
            json!({"spec":{}})
        );
        assert!(!db.exists());
    }

    #[test]
    fn fallback_and_recovery() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("state.json");
        let state =
            json!({"workspaces":[{"id":"w"}],"terminals":{"t":{"spec":{},"history":"cipher"}}});
        save(&path, state.clone()).unwrap();
        save(&path, state).unwrap();
        assert!(!fs::read_to_string(&path).unwrap().contains("cipher"));
        fs::write(
            &path,
            r#"{"workspaces":[{"id":"w","layout":{"type":"leaf","tabs":7}}]}"#,
        )
        .unwrap();
        let (recovered, note) = read(&path, true);
        assert!(!note.is_empty());
        assert_eq!(recovered["terminals"]["t"]["history"], "cipher");
        save(&path, json!({"workspaces":[]})).unwrap();
        assert!(
            read_json(path.with_extension("backup")).unwrap()["terminals"]["t"]["history_ref"]
                .is_string()
        );
        clear(&path).unwrap();
        assert!(!path.with_extension("history.sqlite3").exists());
    }
    #[test]
    fn history_is_never_persisted_in_plain_text() {
        let source = b"\x1b[31mcontents\x1b[0m\x1b]9;secret\x07";
        assert_eq!(plain(source), "contents");
        #[cfg(windows)]
        {
            let body = encode(source).unwrap();
            assert_ne!(body, "contents");
            assert_eq!(decode(&body).unwrap(), b"contents\r\n");
            assert!(decode("invalid!").is_none());
        }
        #[cfg(not(windows))]
        assert!(encode(source).is_none());
    }
    #[test]
    #[ignore = "manual persistence benchmark"]
    fn bench_snapshot() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("state.json");
        let mut v = json!({"workspaces":[],"terminals":{}});
        for i in 0..20 {
            v["terminals"][i.to_string()] =
                json!({"spec":{},"history":STANDARD.encode(vec![i;32768])});
        }
        let mut times = Vec::new();
        for i in 0..60 {
            let start = std::time::Instant::now();
            save(&path, v.clone()).unwrap();
            if i >= 10 {
                times.push(start.elapsed());
            }
        }
        times.sort();
        println!(
            "inline={} layout={} median={:?} p95={:?}",
            v.to_string().len(),
            path.metadata().unwrap().len(),
            times[25],
            times[47]
        );
    }
}
