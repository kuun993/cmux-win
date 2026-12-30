use super::*;
use std::process::Stdio;
use tokio::process::Command;
use which::which;

const SHELLS: [(&str, &str); 4] = [
    (
        "powershell",
        if cfg!(windows) { "PowerShell" } else { "Shell" },
    ),
    ("cmd", "CMD"),
    ("gitbash", "Git Bash"),
    ("wsl", "WSL"),
];

pub(super) fn valid(id: &str) -> bool {
    SHELLS.iter().any(|(key, _)| id == *key)
}

fn label(id: &str) -> &'static str {
    SHELLS
        .iter()
        .find(|(key, _)| id == *key)
        .unwrap_or(&SHELLS[0])
        .1
}
fn executable(id: &str) -> Result<String> {
    let paths: &[&str] = match id {
        "cmd" => &["cmd.exe"],
        "gitbash" => &[
            r"C:\Program Files\Git\bin\bash.exe",
            r"D:\soft\Git\bin\bash.exe",
            "bash.exe",
        ],
        "wsl" => &["wsl.exe"],
        _ if cfg!(windows) => &["powershell.exe"],
        _ => &["/bin/sh"],
    };
    paths
        .iter()
        .find_map(|p| which(p).ok())
        .map(|p| p.to_string_lossy().into_owned())
        .with_context(|| format!("{} 不可用", label(id)))
}

pub(super) fn shells() -> Value {
    Value::Array(
        SHELLS
            .iter()
            .map(|(id, label)| {
                let available = executable(id).is_ok() && (*id != "wsl" || wsl_installed());
                json!({"id":id,"label":label,"available":available})
            })
            .collect(),
    )
}

#[cfg(windows)]
fn wsl_installed() -> bool {
    use std::{os::windows::process::CommandExt, sync::OnceLock};
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| {
        std::process::Command::new("reg.exe")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss",
                "/v",
                "DefaultDistribution",
            ])
            .creation_flags(0x08000000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    })
}
#[cfg(not(windows))]
fn wsl_installed() -> bool {
    false
}

fn distribution_names(output: &[u8]) -> Vec<String> {
    let text = if output.contains(&0) {
        let units: Vec<u16> = output
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(output).into_owned()
    };
    text.trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

pub(super) fn hidden(exe: &str) -> Command {
    let mut cmd = Command::new(exe);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd
}

async fn distributions() -> Vec<String> {
    if !cfg!(windows) || which("wsl.exe").is_err() {
        return vec![];
    }
    let mut cmd = hidden("wsl.exe");
    cmd.args(["--list", "--quiet"]);
    match timeout(Duration::from_secs(4), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => distribution_names(&out.stdout),
        _ => vec![],
    }
}

fn directory_options(pid: &str, body: &Value, spec: &mut Value) -> Result<()> {
    for k in ["local_cwd", "wsl_distro"] {
        ensure!(body[k].is_null() || body[k].is_string(), "目录格式无效");
    }
    let distro = field(body, "wsl_distro");
    if !distro.is_empty() {
        ensure!(
            pid == "wsl"
                && distro.chars().count() <= 128
                && distro.chars().enumerate().all(|(i, c)| c.is_alphanumeric()
                    || "._".contains(c)
                    || (i > 0 && " +()-".contains(c))),
            "请选择有效的 WSL 发行版"
        );
        spec["wsl_distro"] = json!(distro);
    }
    let cwd = field(body, "local_cwd");
    if cwd.is_empty() {
        return Ok(());
    }
    ensure!(!cwd.chars().any(char::is_control), "目录格式无效");
    if pid == "wsl" {
        let bytes = cwd.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\')
        {
            spec["local_cwd"] = json!(format!(
                "/mnt/{}{}",
                (bytes[0] as char).to_ascii_lowercase(),
                cwd[2..].replace('\\', "/")
            ));
        } else {
            ensure!(
                cwd.starts_with('/'),
                "请填写 Linux 绝对路径或带盘符的 Windows 路径"
            );
            spec["local_cwd"] = json!(cwd);
        }
    } else {
        let path = expand(cwd);
        ensure!(
            path.is_absolute() && path.is_dir(),
            "本机目录不存在，请提供绝对路径"
        );
        // Avoid Windows extended-length prefixes in user-visible paths.
        spec["local_cwd"] = json!(std::path::absolute(path)?);
    }
    Ok(())
}

pub(super) fn codex_argv() -> Result<Vec<String>> {
    let env_js = env::var_os("CMUX_WIN_CODEX_JS").filter(|s| !s.is_empty());
    if env_js.is_none()
        && let Ok(native) = which("codex.exe")
    {
        return Ok(vec![native.to_string_lossy().into_owned()]);
    }
    let node = env::var_os("CMUX_WIN_NODE")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| which("node").ok())
        .or_else(|| {
            let dir = env::current_exe().ok()?.parent()?.to_owned();
            let exe = dir.join("node.exe");
            (dir.join("installed.json").is_file() && exe.is_file()).then_some(exe)
        })
        .or_else(|| {
            let exe = PathBuf::from(env::var_os("ProgramFiles")?).join("nodejs/node.exe");
            exe.is_file().then_some(exe)
        });
    if let Some(node) = node {
        let js = "node_modules/@openai/codex/bin/codex.js";
        let mut candidates: Vec<_> = env_js.into_iter().map(PathBuf::from).collect();
        if let Some(dir) = node
            .canonicalize()
            .unwrap_or_else(|_| node.clone())
            .parent()
        {
            candidates.push(dir.join(js));
        }
        if let Some(home) = env::home_dir() {
            for dir in [
                "AppData/Local/Programs/Codex",
                "AppData/Roaming/npm",
                ".npm-global/lib",
            ] {
                candidates.push(home.join(dir).join(js));
            }
        }
        if let Some(script) = candidates.into_iter().find(|p| p.is_file()) {
            return Ok(vec![
                node.to_string_lossy().into_owned(),
                script.to_string_lossy().into_owned(),
            ]);
        }
    }
    let exe = which("codex").context("codex not found in PATH")?;
    Ok(vec![exe.to_string_lossy().into_owned()])
}

fn codex_args(spec: &Value, port: u16, default_cwd: &str) -> Vec<String> {
    let mut args = Vec::new();
    if spec["thread_empty"] != true {
        let id = field(spec, "thread_id");
        if proxy::valid_thread(id) {
            args.extend(["resume".into(), id.to_string()]);
        } else if spec["_resume"] == true {
            args.push("resume".into());
        }
    }
    let cwd = spec["remote_cwd"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(default_cwd);
    args.extend([
        "--remote".into(),
        format!("ws://127.0.0.1:{port}"),
        "--remote-auth-token-env".into(),
        proxy::ROUTE_ENV.into(),
        "-C".into(),
        cwd.into(),
        // Keep history in the terminal across pane resizes. The full-screen
        // Codex UI owns the wheel and only paints a moving viewport into it.
        "--no-alt-screen".into(),
    ]);
    args
}

fn shell_args(pid: &str, spec: &Value) -> Result<Vec<String>> {
    let mut args = Vec::new();
    if pid == "wsl" {
        let mut validated = json!({});
        directory_options(pid, spec, &mut validated)?;
        for (k, opt) in [("wsl_distro", "--distribution"), ("local_cwd", "--cd")] {
            if let Some(value) = validated[k].as_str() {
                args.extend([opt.into(), value.into()]);
            }
        }
    }
    let custom = spec["kind"] == "custom";
    let flags: &[&str] = match (pid, custom) {
        ("cmd", true) => &["/K"],
        ("gitbash", true) => &["-lc"],
        ("gitbash", false) => &["--login", "-i"],
        ("wsl", true) => &["bash", "-lc"],
        ("cmd" | "wsl", false) => &[],
        (_, true) if cfg!(windows) => &["-NoLogo", "-Command"],
        // Scope the wrapper to this PowerShell process. Preserve the user's
        // prompt and report only filesystem locations, including after cd.
        // Host.UI writes Unicode directly. Console.Write loses characters
        // outside Windows PowerShell's current console code page.
        (_, false) if cfg!(windows) => &[
            "-NoLogo",
            "-NoExit",
            "-Command",
            r#"
$global:__cmuxSavedPrompt = $function:prompt
function global:prompt {
    $rendered = & $global:__cmuxSavedPrompt
    if ($PWD.Provider.Name -eq 'FileSystem') {
        $Host.UI.Write(([string][char]27 + ']9;9;' + $PWD.ProviderPath + [char]7))
    }
    $rendered
}"#,
        ],
        (_, true) => &["-c"],
        (_, false) => &[],
    };
    args.extend(flags.iter().map(|v| v.to_string()));
    if custom {
        let cmd = field(spec, "command");
        ensure!(
            !cmd.trim().is_empty() && !cmd.contains('\0'),
            "命令不能为空"
        );
        // /K takes a single command line. Sending extra lines as terminal
        // input would instead type them into the first interactive program.
        if pid == "cmd" && cmd.contains(['\r', '\n']) {
            args.push(
                cmd.lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty())
                    .collect::<Vec<_>>()
                    .join(" & "),
            );
        } else {
            args.push(cmd.into());
        }
    }
    Ok(args)
}

impl Remote {
    pub fn spec(&self, body: &Value) -> Result<Value> {
        let kind = field(body, "kind");
        let title = field(body, "title");
        let mut spec = json!({"kind":kind});
        match kind {
            "jupyter" => {
                let state = self.state.lock().unwrap();
                let p = state.profile(&body["profile_id"])?;
                spec = json!({"kind":kind,"profile_id":p.id,"binding":p.binding(kind)?,
                    "title":format!("Jupyter · {}",p.name),"subtitle":p.name});
                if let Some(name) = body.get("jupyter_terminal") {
                    spec["jupyter_terminal"] = json!(jupyter::terminal_name(name)?);
                }
            }
            "ssh" | "codex" => {
                let state = self.state.lock().unwrap();
                let p = state.profile(&body["profile_id"])?;
                let cwd = body["remote_cwd"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&p.default_remote_cwd);
                ensure!(!cwd.chars().any(char::is_control), "远端目录必须是绝对路径");
                let cwd = if cwd.trim().is_empty() && kind == "codex" {
                    "/"
                } else {
                    cwd.trim()
                };
                let drive_path = matches!(cwd.as_bytes(), [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic());
                ensure!(
                    cwd.is_empty() || cwd.starts_with('/') || (kind == "codex" && drive_path),
                    "远端目录必须是绝对路径"
                );
                let (label, host) = if kind == "ssh" {
                    ("SSH", &p.ssh_target)
                } else {
                    ("Codex", &p.remote_host)
                };
                let fallback = if cwd.is_empty() { host } else { cwd };
                let directory = if cwd.is_empty() { "~" } else { cwd };
                spec = json!({"kind":kind,"profile_id":p.id,"binding":p.binding(kind)?,"remote_cwd":cwd,
                    "title":format!("{label} · {fallback}"),"subtitle":format!("{host} · {directory}")});
                if kind == "ssh" && p.tmux {
                    spec["tmux_session"] = json!(format!("cmux-{}", Uuid::new_v4().simple()));
                }
            }
            "shell" | "custom" => {
                let cfg = self.config();
                let pid = body["shell_profile"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(field(&cfg, "shell_profile"));
                let pid = if valid(pid) { pid } else { "powershell" };
                let label = label(pid);
                spec["shell_profile"] = json!(pid);
                directory_options(pid, body, &mut spec)?;
                if kind == "custom" {
                    let cmd = field(body, "command");
                    ensure!(
                        !cmd.trim().is_empty() && !cmd.contains('\0'),
                        "命令不能为空"
                    );
                    spec["command"] = json!(cmd);
                    let first = cmd.trim_start().lines().next().unwrap_or_default();
                    spec["title"] = json!(first.chars().take(40).collect::<String>());
                    spec["subtitle"] = json!(format!("本机 · {label} · 自定义"));
                } else {
                    spec["title"] = spec["wsl_distro"]
                        .as_str()
                        .map_or_else(|| json!(label), Value::from);
                    spec["subtitle"] = body["local_cwd"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map_or_else(|| json!(format!("本机 · {label}")), Value::from);
                }
            }
            _ => bail!("未知类型"),
        }
        if kind == "custom" && !title.trim().is_empty() {
            let name = title.trim();
            ensure!(!name.chars().any(char::is_control), "命令名称格式无效");
            spec["title"] = json!(name.chars().take(80).collect::<String>());
        } else if kind != "custom" && !title.is_empty() {
            spec["title"] = json!(title);
        }
        Ok(spec)
    }

    pub fn argv(&self, spec: &Value) -> Result<Vec<String>> {
        match field(spec, "kind") {
            "ssh" => self.state.lock().unwrap().bound(spec)?.ssh(spec),
            "codex" => {
                let cfg = {
                    let state = self.state.lock().unwrap();
                    state.bound(spec)?;
                    if let Some(error) = &state.proxy_error {
                        bail!("{error}")
                    }
                    state.cfg.clone()
                };
                let mut argv = codex_argv()?;
                argv.extend(codex_args(
                    spec,
                    self.proxy_port,
                    field(&cfg, "default_remote_cwd"),
                ));
                Ok(argv)
            }
            "shell" | "custom" => {
                let cfg = self.config();
                let pid = spec["shell_profile"]
                    .as_str()
                    .unwrap_or(field(&cfg, "shell_profile"));
                let mut argv = vec![executable(pid)?];
                argv.extend(shell_args(pid, spec)?);
                Ok(argv)
            }
            _ => bail!("未知类型"),
        }
    }
}

pub(super) async fn doctor(State(remote): State<Remote>) -> Json<Value> {
    let distributions = distributions().await;
    let shells = shells();
    let probe = crate::Paths::load().ok();
    let pty = probe.as_ref().is_some_and(|p| p.bin("pty").is_file());
    let browser = probe.as_ref().is_some_and(|p| {
        (p.root.join("node.exe").is_file() || which("node").is_ok())
            && p.root
                .join("node_modules/playwright-core/package.json")
                .is_file()
            && ["worker.mjs", "dist/worker.mjs"]
                .iter()
                .any(|f| p.root.join(f).is_file())
    });
    let mut checks = Vec::new();
    let mut add = |id: &str, name: &str, ok: bool, help: &str| {
        checks.push(json!({"id":id,"name":name,"ok":ok,"help":if ok{"可用"}else{help}}));
    };
    add(
        "shell",
        "本机终端",
        shells
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["available"] == true),
        "检查 PowerShell 或 CMD 路径",
    );
    add("pty", "PTY · rust", pty, "检查 cmux-pty.exe");
    add(
        "ssh",
        "OpenSSH",
        which("ssh").is_ok(),
        "在 Windows 可选功能中安装 OpenSSH 客户端",
    );
    add(
        "wsl",
        "WSL",
        !distributions.is_empty(),
        "可选，使用 wsl --install 安装 Linux 发行版",
    );
    add(
        "git",
        "Git",
        which("git").is_ok(),
        "安装 Git 并加入 PATH 后重启服务",
    );
    add(
        "codex",
        "Codex",
        codex_argv().is_ok(),
        "安装 Codex CLI，确保当前用户可以执行 codex",
    );
    for name in ["Claude", "Gemini"] {
        let id = name.to_ascii_lowercase();
        add(
            &id,
            name,
            which(&id).is_ok(),
            "可选，安装对应 CLI 后重启服务",
        );
    }
    let state = remote.state.lock().unwrap();
    add(
        "proxy",
        "Codex 代理",
        state.proxy_error.is_none(),
        state.proxy_error.as_deref().unwrap_or(""),
    );
    add(
        "playwright",
        "浏览器自动化组件",
        browser,
        "检查 Node、Playwright 及浏览器",
    );
    let mut recovered = state.recovered.clone();
    if state.history_clear_failed {
        recovered.push_str("未能完全清除旧历史，请检查数据目录。");
    }
    Json(
        json!({"checks":checks,"shell_profiles":shells,"wsl_distros":distributions,"home":env::home_dir(),"recovered":recovered,
        "history_supported":cfg!(windows),"history_clear_failed":state.history_clear_failed,
        "restore_history":state.cfg["restore_history"]}),
    )
}

pub(super) async fn ssh_check(State(remote): State<Remote>, Json(data): Json<Value>) -> Reply {
    let p = remote
        .state
        .lock()
        .unwrap()
        .profile(data.get("profile_id").ok_or_else(|| bad("请选择服务器"))?)
        .map_err(bad)?
        .clone();
    let args = p.ssh_base().map_err(bad)?;
    let mut cmd = hidden(&args[0]);
    cmd.args(&args[1..]).args(["-T","-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","ClearAllForwardings=yes","-o","ForwardAgent=no",&p.ssh_target,
        r#"printf 'cmux-ready\n'; for x in tmux node git; do command -v "$x" >/dev/null && echo "$x"; done; :"#]);
    let Ok(Ok(out)) = timeout(Duration::from_secs(12), cmd.output()).await else {
        return Err(bad("SSH 检查超时或客户端不可用"));
    };
    let lines = String::from_utf8_lossy(&out.stdout);
    let has = |name: &str| lines.lines().any(|l| l == name);
    if !out.status.success() || !has("cmux-ready") {
        return Err(bad(
            "请先在本机终端通过 ssh 登录并核对主机密钥。文件功能需要免交互认证。",
        ));
    }
    Ok(Json(
        json!({"tmux":has("tmux"),"node":has("node"),"git":has("git")}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn multiline_commands_use_the_selected_shell() {
        let script = "cd work\r\n\r\nkimi resume";
        let body = json!({"kind":"custom","command":script});
        assert_eq!(
            shell_args("cmd", &body).unwrap(),
            ["/K", "cd work & kimi resume"]
        );
        for shell in ["powershell", "gitbash", "wsl"] {
            assert_eq!(shell_args(shell, &body).unwrap().last().unwrap(), script);
        }
    }

    #[test]
    fn utf16_distributions_and_argv() {
        let bytes: Vec<_> = " Ubuntu 24.04 \r\n Debian\r\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(distribution_names(&bytes), ["Ubuntu 24.04", "Debian"]);
        let body = json!({"kind":"shell","shell_profile":"wsl","wsl_distro":"Ubuntu 24.04","local_cwd":r"C:\Users\Work Space"});
        assert_eq!(
            shell_args("wsl", &body).unwrap(),
            [
                "--distribution",
                "Ubuntu 24.04",
                "--cd",
                "/mnt/c/Users/Work Space"
            ]
        );
        for bad in ["--help", "a\nb", "dist/../../", " "] {
            assert!(shell_args("wsl", &json!({"wsl_distro":bad})).is_err());
        }
    }
    #[test]
    fn codex_uses_terminal_scrollback_for_new_and_resumed_threads() {
        let id = "019c7714-3b77-74d1-9866-e1f484aae2ab";
        for (spec, mut expected) in [
            (json!({}), vec![]),
            (json!({"thread_id":id,"_resume":true}), vec!["resume", id]),
            (
                json!({"thread_id":id,"_resume":true,"thread_empty":true}),
                vec![],
            ),
            (json!({"_resume":true}), vec!["resume"]),
        ] {
            expected.extend([
                "--remote",
                "ws://127.0.0.1:1234",
                "--remote-auth-token-env",
                proxy::ROUTE_ENV,
                "-C",
                "/work dir",
                "--no-alt-screen",
            ]);
            assert_eq!(codex_args(&spec, 1234, "/work dir"), expected);
        }
    }
}
