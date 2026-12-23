//! Native desktop launcher, local API, PTY supervisor and CLI.
mod api;
mod book;
mod cli;
mod history;
mod remote;
mod terminal;
mod update;
mod worker;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::sleep;

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}
fn id(prefix: &str) -> String {
    format!(
        "{}-{}",
        prefix,
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    )
}
fn s<'a>(obj: &'a Value, key: &str) -> &'a str {
    obj[key].as_str().unwrap_or("")
}
fn read_json(path: impl AsRef<Path>) -> Result<Value> {
    let text = fs::read_to_string(path)?;
    Ok(serde_json::from_str(text.trim_start_matches('\u{feff}'))?)
}
/// Windows byte-range locking needs a readable or writable handle.
/// An append-only handle fails even for a newly created, uncontended file.
fn acquire(path: &Path, busy: &str) -> Result<fs::File> {
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(fs::TryLockError::WouldBlock) => bail!("{busy}"),
        Err(fs::TryLockError::Error(e)) => {
            Err(e).with_context(|| format!("不能锁定 {}", path.display()))
        }
    }
}

#[test]
fn service_and_update_locks_are_exclusive_and_released_on_exit() {
    let tmp = tempfile::tempdir().unwrap();
    let server = tmp.path().join("server.lock");
    let update = tmp.path().join("update.lock");
    let first = acquire(&server, "busy").unwrap();
    let _updating = acquire(&update, "busy").unwrap();
    assert_eq!(acquire(&server, "busy").unwrap_err().to_string(), "busy");
    drop(first);
    let _restart = acquire(&server, "busy").unwrap();
    assert!(acquire(&update, "busy").is_err());
}
fn atomic(path: &Path, data: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut file = tempfile::NamedTempFile::new_in(path.parent().context("missing directory")?)?;
    file.write_all(data)?;
    file.flush()?;
    file.persist(path)?;
    Ok(())
}
#[derive(Clone)]
struct Paths {
    root: PathBuf,
    data: PathBuf,
    version: String,
    key: Option<String>,
    manual_only: bool,
    port: u16,
}
impl Paths {
    fn load() -> Result<Self> {
        let exe = env::current_exe()?;
        let dir = exe.parent().context("missing application folder")?;
        let installed = dir.join("installed.json").is_file();
        let root = if installed {
            dir.to_owned()
        } else if let Some(r) = env::var_os("CMUX_WIN_ROOT") {
            PathBuf::from(r)
        } else if dir.join("static").is_dir() {
            dir.to_owned()
        } else {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .canonicalize()?
        };
        let meta = if installed {
            read_json(root.join("installed.json"))?
        } else {
            Value::Null
        };
        let data = if installed {
            PathBuf::from(env::var_os("LOCALAPPDATA").context("LOCALAPPDATA unavailable")?)
                .join("cmux-win")
        } else {
            env::var_os("CMUX_WIN_DATA_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| root.clone())
        };
        fs::create_dir_all(&data)?;
        let cfg = read_json(data.join("config.json")).unwrap_or_default();
        let port = env::var("CMUX_WIN_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .or_else(|| cfg["port"].as_u64()?.try_into().ok())
            .or_else(|| cfg["port"].as_str()?.parse().ok())
            .unwrap_or(18791);
        Ok(Self {
            root,
            data,
            version: meta["version"]
                .as_str()
                .unwrap_or(env!("CARGO_PKG_VERSION"))
                .to_string(),
            key: meta["public_key"].as_str().map(String::from),
            manual_only: meta["manual_only"] != false,
            port,
        })
    }
    fn bin(&self, name: &str) -> PathBuf {
        let exe = format!("cmux-{name}{}", env::consts::EXE_SUFFIX);
        let path = self.root.join(&exe);
        if path.is_file() || self.key.is_some() {
            return path;
        }
        let dir = self
            .root
            .join("native")
            .join(name.trim_end_matches("-host"))
            .join("target");
        for variant in if cfg!(debug_assertions) {
            ["debug", "release"]
        } else {
            ["release", "debug"]
        } {
            let p = dir.join(variant).join(&exe);
            if p.is_file() {
                return p;
            }
        }
        path
    }
    fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
    #[cfg(windows)]
    fn detach(&self, arg: &str) -> Result<()> {
        use std::{os::windows::ffi::OsStrExt, ptr::null};
        use windows_sys::Win32::{
            Foundation::CloseHandle,
            System::Threading::{
                CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CreateProcessW, PROCESS_INFORMATION,
                STARTUPINFOW,
            },
        };

        // Redirecting stdio alone can keep the caller's original pipes open. Spawn
        // with bInheritHandles=FALSE so a script capturing CLI output gets EOF.
        let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
        let exe = wide(&env::current_exe()?);
        let dir = wide(&self.root);
        ensure!(
            matches!(arg, "serve" | "restart-service" | "auto-update"),
            "invalid background command"
        );
        let mut line: Vec<_> = format!("cmux-win.exe {arg}\0").encode_utf16().collect();
        let startup = STARTUPINFOW {
            cb: size_of::<STARTUPINFOW>() as u32,
            ..Default::default()
        };
        let mut info = PROCESS_INFORMATION::default();
        // SAFETY: All path buffers are NUL-terminated, line is writable and the
        // two returned handles belong to this process only on success.
        unsafe {
            if CreateProcessW(
                exe.as_ptr(),
                line.as_mut_ptr(),
                null(),
                null(),
                0,
                CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP,
                null(),
                dir.as_ptr(),
                &startup,
                &mut info,
            ) == 0
            {
                return Err(std::io::Error::last_os_error().into());
            }
            CloseHandle(info.hThread);
            CloseHandle(info.hProcess);
        }
        Ok(())
    }
    #[cfg(not(windows))]
    fn detach(&self, arg: &str) -> Result<()> {
        let mut cmd = Command::new(env::current_exe()?);
        cmd.arg(arg)
            .current_dir(&self.root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        Ok(())
    }
    fn window(&self, service: &Value) -> Result<()> {
        if env::var_os("CMUX_WIN_NO_OPEN").is_some() {
            return Ok(());
        }
        let mode = env::var("CMUX_WIN_WINDOW").unwrap_or_default();
        // An upgrade leaves live terminals on the previous service. Its HTML
        // must not be cached under the newly installed version's URL.
        let version = service["version"]
            .as_str()
            .filter(|v| update::version(v).is_ok())
            .unwrap_or(&self.version);
        let url = format!("{}/?v={version}", self.url());
        if mode != "edge" {
            let host = self.bin("desktop-host");
            let started = Command::new(host)
                .current_dir(&self.root)
                .arg(&url)
                .status();
            if started.is_ok_and(|s| s.success()) {
                return Ok(());
            }
            ensure!(mode != "tauri", "Tauri 桌面启动失败，请检查 WebView2");
        }
        #[cfg(windows)]
        {
            for dir in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]
                .iter()
                .filter_map(env::var_os)
            {
                let exe = PathBuf::from(dir).join("Microsoft/Edge/Application/msedge.exe");
                if exe.is_file() {
                    Command::new(exe)
                        .arg(format!("--app={url}"))
                        .arg("--new-window")
                        .spawn()?;
                    return Ok(());
                }
            }
            Command::new("rundll32.exe")
                .args(["url.dll,FileProtocolHandler", &url])
                .spawn()?;
        }
        #[cfg(not(windows))]
        Command::new("xdg-open").arg(url).spawn()?;
        Ok(())
    }
}

#[tokio::main(worker_threads = 4)]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let first = args.first().map(String::as_str).unwrap_or("");
    if first == "cli" {
        return cli::run(args[1..].to_vec()).await;
    }
    if env::current_exe()?.file_stem() == Some(std::ffi::OsStr::new("cmux")) {
        return cli::run(args).await;
    }
    let p = Paths::load()?;
    let client = cli::Client::new(&p)?;
    match first {
        "--version" => println!("{}", p.version),
        "serve" | "restart-service" => {
            if first == "restart-service" {
                sleep(Duration::from_secs(1)).await;
            }
            if let Err(e) = api::serve(p.clone()).await {
                let _ = fs::write(p.data.join("server.log"), format!("启动失败: {e}"));
                return Err(e);
            }
        }
        "update" => {
            return update::run(
                &p,
                args.get(1).context(
                    "update enable|disable|status|check|install|rollback|channel stable|preview",
                )?,
                args.get(2).map(String::as_str),
            )
            .await;
        }
        "auto-update" => return update::run(&p, "auto", None).await,
        "stop" | "--stop" => {
            if client.ready().await {
                client.post("shutdown", json!({})).await?;
                for _ in 0..100 {
                    if !client.ready().await {
                        break;
                    }
                    sleep(Duration::from_millis(50)).await;
                }
                ensure!(!client.ready().await, "服务未能按时停止，请检查活动终端");
                println!("cmux-win stopped")
            } else {
                println!("cmux-win is not running")
            }
        }
        "--help" | "-h" => println!(
            "cmux-win [--folder PATH | --version | serve | stop | cli --help | update status]"
        ),
        "" | "--folder" => {
            let service = if let Some(info) = client.ready_info().await {
                info
            } else {
                p.detach("serve")?;
                let start = std::time::Instant::now();
                loop {
                    if let Some(info) = client.ready_info().await {
                        break info;
                    }
                    ensure!(
                        start.elapsed() < Duration::from_secs(30),
                        "启动超时，请检查 {}",
                        p.data.join("server.log").display()
                    );
                    sleep(Duration::from_millis(120)).await
                }
            };
            if first == "--folder" {
                let dir = std::path::absolute(args.get(1).context("需要项目目录")?)?;
                ensure!(dir.is_dir(), "项目目录不存在");
                let title = dir.file_name().and_then(|n| n.to_str()).unwrap_or("Shell");
                client
                    .post(
                        "workspaces",
                        json!({"kind":"shell","local_cwd":dir,"title":title}),
                    )
                    .await?;
            }
            if p.key.is_some() && !p.manual_only && p.data.join("auto-update.enabled").exists() {
                let _ = p.detach("auto-update");
            }
            p.window(&service)?;
        }
        _ => bail!("未知命令，使用 cmux-win --help"),
    }
    Ok(())
}
