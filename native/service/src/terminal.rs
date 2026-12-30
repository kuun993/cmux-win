mod activity;
mod buffer;
mod jupyter;
mod preview;
pub use preview::refresh_previews;
mod recovery;
pub(crate) use recovery::valid_session;

use activity::{Report, Source};

use super::*;
use crate::{api::App, history::ANSI, remote::CodexActivity};
use buffer::OutputBuffer;
use bytes::Bytes;
use regex::Regex;
use std::collections::VecDeque;
use std::sync::LazyLock;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, ChildStdout},
    sync::{broadcast, mpsc, oneshot},
    time::timeout,
};

static OSC: LazyLock<regex::bytes::Regex> = LazyLock::new(|| {
    regex::bytes::Regex::new(
        r"(?-u)\x1b\](0;|2;|7;|9;9;|7501;|133;|9;|777;notify;|99;)([^\x07\x1b]*)(?:\x07|\x1b\\)",
    )
    .unwrap()
});
static URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[^\w./@-])(?:(https?)://)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):([0-9]{1,5})(/[A-Za-z0-9_./%+~-]{1,256})?").unwrap()
});
// Keep the original grid through repeated pane and preview resizes. Bound
// cold replay work and keep this in sync with maxReplaySizes in terminal.ts.
const MAX_REPLAY_SIZES: usize = 128;

pub struct Term {
    pub tid: String,
    pub wid: String,
    pub spec: Value,
    pub tab_name: String,
    recovery: recovery::Recovery,
    launch_directory: Option<String>,
    pub created: f64,
    pub buffer: OutputBuffer,
    // Socket reconnects share a stream. A Codex process that rebuilds the
    // transcript starts a new stream even when the tab ID stays the same.
    output_stream: String,
    pub state: String,
    pub detail: String,
    source: Source,
    program: Option<String>,
    pub writer: Option<mpsc::Sender<Vec<u8>>>,
    pub output: broadcast::Sender<Bytes>,
    pub generation: u64,
    pub retries: u32,
    pub encrypted: Option<String>,
    // Keep the prior run accessible even when a full-screen program clears
    // the visible buffer or a new checkpoint replaces the encrypted tail.
    pub restored_output: Option<String>,
    pub dirty: bool,
    cancel: Option<oneshot::Sender<()>>,
    dimensions: (u16, u16),
    // Absolute stream byte offset, columns, rows. No output is duplicated.
    replay_sizes: VecDeque<(u64, u16, u16)>,
    exit: Option<i32>,
    urls: Vec<String>,
    live_urls: Vec<String>,
    // CLI titles are transient terminal output, never part of the saved launcher.
    cli_title: String,
    tail: Vec<u8>,
}
impl Term {
    pub fn new(wid: &str, spec: Value, buffer_limit: usize) -> Self {
        Self {
            tid: id("t"),
            wid: wid.to_owned(),
            spec,
            tab_name: String::new(),
            recovery: recovery::Recovery::default(),
            launch_directory: None,
            created: now(),
            buffer: OutputBuffer::new(buffer_limit),
            output_stream: id("out"),
            state: "paused".into(),
            detail: String::new(),
            source: Source::Terminal,
            program: None,
            writer: None,
            output: broadcast::channel(64).0,
            generation: 0,
            retries: 0,
            encrypted: None,
            restored_output: None,
            dirty: false,
            cancel: None,
            dimensions: (35, 130),
            replay_sizes: VecDeque::new(),
            exit: None,
            urls: vec![],
            live_urls: vec![],
            cli_title: String::new(),
            tail: Vec::new(),
        }
    }
    pub fn alive(&self) -> bool {
        self.writer.is_some()
    }
    pub fn meta(&self) -> Value {
        json!({"id":self.tid,"workspace_id":self.wid,"title":s(&self.spec,"title"),"subtitle":s(&self.spec,"subtitle"),
 "kind":self.spec["kind"],"state":self.state,"state_detail":self.detail,"created_at":self.created,
 "activity_source":self.source.label(),"program":self.program,"cli_title":self.cli_title,"tab_name":self.tab_name,
 "alive":self.alive(),"preview_urls":self.preview_urls(),"spec":self.spec,"exitstatus":self.exit,
 "recovery":self.recovery_meta(),"has_restored_output":self.restored_output.is_some()})
    }
    pub fn attach_meta(&self, scrollback: u64) -> Value {
        let mut info = self.meta();
        // The local PTY also hosts ssh.exe. The browser and the remote shell
        // may both run on a different OS, so neither identifies the backend.
        if cfg!(windows) && self.spec["kind"] != "jupyter" {
            info["pty_backend"] = json!("conpty");
        }
        info["output_stream"] = json!(self.output_stream);
        info["terminal_scrollback"] = json!(scrollback);
        info["buffer_start"] = json!(self.buffer.start());
        info["buffer_length"] = json!(self.buffer.len());
        if !self.replay_sizes.is_empty() && self.buffer.len() > 0 {
            // Keep the size in effect at the retained boundary, even if a
            // settings change trimmed the buffer without any new output.
            let start = self.buffer.start();
            let first = self
                .replay_sizes
                .iter()
                .rposition(|s| s.0 <= start)
                .unwrap_or(0);
            let sizes: Vec<_> = self
                .replay_sizes
                .iter()
                .skip(first)
                .map(|&(offset, cols, rows)| (offset.max(start), cols, rows))
                .collect();
            info["replay_sizes"] = json!(sizes);
        }
        if self.buffer.start() > 0 {
            info["replay_modes"] = json!(self.buffer.replay_modes());
            info["replay_modes_off"] = json!(self.buffer.replay_modes_off());
        }
        info
    }
    pub fn sync_remote(&mut self, app: &App) -> bool {
        let Some(changes) = app.remote.session(&self.tid) else {
            return false;
        };
        for key in ["binding", "profile_id", "thread_id", "thread_empty"] {
            if let Some(v) = changes.get(key) {
                self.spec[key] = v.clone()
            }
        }
        changes["upstream_lost"] == true
    }
    pub fn stop(&mut self) {
        self.generation += 1;
        self.writer = None;
        if let Some(cancel) = self.cancel.take() {
            let _ = cancel.send(());
        }
        self.reset_activity();
        self.state = "paused".into();
        self.retries = 0;
    }
    pub fn mark_input(&mut self) {
        self.reset_activity();
        self.state = "working".into();
    }
    fn begin_codex_transcript(&mut self, limit: usize) {
        // Resume repaints the thread itself. Old cursor addresses, mouse
        // modes and byte offsets belong to the previous PTY. Keep the
        // encrypted previous output available separately from the live grid.
        self.output_stream = id("out");
        self.buffer = OutputBuffer::new(limit);
        self.replay_sizes.clear();
        self.dirty = false;
    }
    fn initial_state(&mut self) {
        self.reset_activity();
        if self.spec["kind"] == "codex"
            && self.spec["thread_empty"] != true
            && remote::valid_thread(s(&self.spec, "thread_id"))
        {
            self.state = "restoring".into();
            self.detail = "正在恢复 Codex 会话".into();
        }
    }
    pub fn observe_codex(&mut self, activity: CodexActivity) -> bool {
        if !self.alive() || self.spec["kind"] != "codex" {
            return false;
        }
        let state = match activity {
            CodexActivity::Working => "working",
            CodexActivity::Blocked => "blocked",
            CodexActivity::Idle => "idle",
            CodexActivity::Done => "done",
            CodexActivity::Error => "error",
        };
        // Keep explicit OSC detail and completion until work starts again.
        if (self.state == state && self.source != Source::Terminal)
            || (matches!(self.state.as_str(), "done" | "error") && state == "idle")
        {
            return false;
        }
        self.state = state.into();
        self.detail.clear();
        self.source = Source::Proxy;
        self.program = Some("codex".into());
        true
    }
    pub fn initial_grid(&mut self, grid: &Value) -> Result<()> {
        if grid.is_null() {
            return Ok(());
        }
        let (rows, cols) = (
            grid["rows"].as_u64().unwrap_or(0),
            grid["cols"].as_u64().unwrap_or(0),
        );
        ensure!(
            (1..=500).contains(&rows) && (2..=1000).contains(&cols),
            "无效终端尺寸"
        );
        self.dimensions = (rows as u16, cols as u16);
        Ok(())
    }
    pub fn resize(&mut self, rows: u64, cols: u64) -> Result<Vec<u8>> {
        ensure!(
            (1..=32767).contains(&rows) && (1..=32767).contains(&cols),
            "无效终端尺寸"
        );
        self.dimensions = (rows as u16, cols as u16);
        let mut frame = vec![0; 4];
        frame.extend_from_slice(&(rows as u16).to_be_bytes());
        frame.extend_from_slice(&(cols as u16).to_be_bytes());
        Ok(frame)
    }
    pub async fn start(
        &mut self,
        app: &App,
        task: Option<Vec<String>>,
        resume: bool,
    ) -> Result<()> {
        self.launch(app, task, resume, self.spec.clone()).await
    }
    pub async fn launch(
        &mut self,
        app: &App,
        task: Option<Vec<String>>,
        resume: bool,
        mut spec: Value,
    ) -> Result<()> {
        spec["_resume"] = json!(resume);
        spec["_retry"] = json!(self.retries > 0);
        if spec["kind"] == "jupyter" {
            return self.start_jupyter(app);
        }
        let argv = match task {
            Some(args) => args,
            None => app.remote.argv(&spec)?,
        };
        ensure!(
            !argv.is_empty() && argv.iter().all(|a| !a.contains('\0')),
            "无效的终端命令"
        );
        let cwd = spec["local_cwd"]
            .as_str()
            .filter(|v| !v.is_empty() && spec["shell_profile"] != "wsl")
            .map(PathBuf::from)
            .or_else(env::home_dir)
            .context("主目录不可用")?;
        if matches!(s(&spec, "kind"), "shell" | "custom") {
            ensure!(cwd.is_dir(), "本机目录不存在或无法访问");
        }
        let launch = frame(&serde_json::to_vec(&(
            argv,
            &cwd,
            self.dimensions.0,
            self.dimensions.1,
            std::process::id(),
        ))?)?;
        let mut cmd = tokio::process::Command::new(app.paths.bin("pty"));
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor")
            .env("CMUX_WIN", "1");
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        // Never let a service started from another terminal pass that tab's
        // hook destination to an unrelated PTY.
        cmd.env_remove("CMUX_WIN_TERMINAL_ID")
            .env_remove("CMUX_WIN_GENERATION")
            .env_remove("CMUX_WIN_EXE");
        if !matches!(s(&spec, "kind"), "ssh" | "codex") && spec["shell_profile"] != "wsl" {
            cmd.env("CMUX_WIN_TERMINAL_ID", &self.tid)
                .env("CMUX_WIN_GENERATION", (self.generation + 1).to_string())
                .env("CMUX_WIN_PORT", app.paths.port.to_string())
                .env("CMUX_WIN_EXE", env::current_exe()?);
            if env::var_os("PI_PROGRAM_STATUS").is_none() {
                cmd.env("PI_PROGRAM_STATUS", "1");
            }
        }
        if matches!(s(&spec, "kind"), "shell" | "custom") && spec["shell_profile"] != "wsl" {
            cmd.env("CMUX_WIN_TRACK_SHELL", "1");
            #[cfg(windows)]
            if spec["shell_profile"] == "cmd" {
                let prompt = env::var("PROMPT").unwrap_or_else(|_| "$P$G".into());
                cmd.env("PROMPT", format!(r"$E]9;9;$P$E\{prompt}"));
            } else if spec["shell_profile"] == "gitbash" && spec["kind"] == "shell" {
                let old = env::var("PROMPT_COMMAND").unwrap_or_default();
                cmd.env(
                    "PROMPT_COMMAND",
                    format!("{old}\nprintf '\\033]9;9;%s\\007' \"$(pwd -W 2>/dev/null || pwd)\""),
                );
            }
        }
        if spec["kind"] == "task" {
            cmd.env("PORT", spec["env_port"].to_string());
        }
        if matches!(s(&spec, "kind"), "ssh" | "codex") {
            let (key, value) = app.remote.register(&self.tid, &spec)?;
            if !key.is_empty() {
                cmd.env(key, value);
            }
            self.sync_remote(app);
        }
        let mut child = cmd.spawn().context("cmux-pty 启动失败")?;
        let mut stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let pid = timeout(Duration::from_secs(15), async {
            stdin.write_all(&launch).await?;
            stdout.read_u32().await
        })
        .await
        .context("终端启动超时")?
        .context("无法启动终端，请检查命令和工作目录")?;
        // Only switch after the PTY has acknowledged the launch. A failed
        // spawn must leave the current transcript readable.
        if spec["kind"] == "codex" && self.buffer.end() > 0 {
            self.begin_codex_transcript(app.remote.buffer_limit());
        }
        self.started_local(&spec, &cwd);
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(16);
        let (cancel, closed) = oneshot::channel();
        self.cancel = Some(cancel);
        self.writer = Some(tx);
        // An open view on a restored, paused tab must reconnect too.
        self.output = broadcast::channel(64).0;
        self.generation += 1;
        self.exit = None;
        self.urls.clear();
        self.live_urls.clear();
        self.tail.clear();
        self.cli_title.clear();
        self.initial_state();
        let writer = tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if stdin.write_all(&frame).await.is_err() {
                    break;
                }
            }
        });
        let (app, tid, generation) = (app.clone(), self.tid.clone(), self.generation);
        if self.state == "restoring" {
            // Older CLIs may open a picker without sending a resume request.
            let (app, tid) = (app.clone(), tid.clone());
            tokio::spawn(async move {
                sleep(Duration::from_secs(30)).await;
                let mut book = app.book.lock().await;
                if let Some(term) = book.terms.get_mut(&tid)
                    && term.generation == generation
                    && term.state == "restoring"
                    && term.observe_codex(CodexActivity::Idle)
                {
                    app.emit(json!({"type":"terminal","terminal":term.meta()}));
                }
            });
        }
        if let Some(mut status) = child.stderr.take() {
            let (app, tid) = (app.clone(), tid.clone());
            tokio::spawn(async move {
                while let Ok(active @ 0..=2) = status.read_u8().await {
                    if active == 2 {
                        eprintln!("终端 {tid} 调整尺寸失败，已重试两次");
                        continue;
                    }
                    let mut book = app.book.lock().await;
                    let Some(term) = book
                        .terms
                        .get_mut(&tid)
                        .filter(|t| t.alive() && t.generation == generation)
                    else {
                        break;
                    };
                    if term.observe_shell(active == 1) {
                        app.emit(json!({"type":"terminal","terminal":term.meta()}));
                    }
                }
            });
        }
        tokio::spawn(async move {
            let mut child = child;
            tokio::select! {
                biased;
                _ = closed => {
                    #[cfg(unix)]
                    if pid > 1 && pid <= i32::MAX as u32 {
                        // SAFETY: our helper returned the new PTY process group ID.
                        unsafe { libc::kill(-(pid as i32), libc::SIGKILL); }
                    }
                    #[cfg(windows)]
                    let _ = pid;
                    let _ = child.kill().await;
                }
                _ = pump(app, tid, generation, stdout, &mut child) => {}
            }
            writer.abort();
        });
        Ok(())
    }
    fn observe(&mut self, chunk: &[u8]) -> (bool, Vec<Value>, bool) {
        // Record only dimensions that actually receive output. A window drag
        // can issue many resizes between two writes.
        let (rows, cols) = self.dimensions;
        if !chunk.is_empty()
            && self
                .replay_sizes
                .back()
                .is_none_or(|&(_, c, r)| (c, r) != (cols, rows))
        {
            if self.replay_sizes.len() == MAX_REPLAY_SIZES {
                self.replay_sizes.pop_front();
            }
            self.replay_sizes.push_back((self.buffer.end(), cols, rows));
        }
        self.buffer.push(chunk);
        self.dirty = true;
        let mut changed = false;
        let mut notices = vec![];
        let mut agent_status = false;
        // A PTY read can split both the OSC terminator and a UTF-8 codepoint.
        self.tail.extend_from_slice(chunk);
        let mut consumed = 0;
        if self.tail.contains(&0x1b) {
            let tail = std::mem::take(&mut self.tail);
            for m in OSC.captures_iter(&tail) {
                let sequence = m.get(0).unwrap();
                consumed = sequence.end();
                let Ok(raw) = std::str::from_utf8(&m[2]) else {
                    continue;
                };
                let text = raw.trim();
                let notice = match &m[1] {
                    b"7;" | b"9;9;" => {
                        if sequence.len() <= 8192 {
                            changed |= self.directory_report(&m[1], raw);
                        }
                        continue;
                    }
                    b"0;" | b"2;" => {
                        if sequence.len() <= 4096 {
                            let title = tab_name(text);
                            if self.cli_title != title {
                                self.cli_title = title;
                                changed = true;
                            }
                        }
                        continue;
                    }
                    b"7501;" => {
                        if text == "?" {
                            self.answer_probe();
                        } else if sequence.len() <= 4096
                            && let Some(report) = Report::parse(text)
                        {
                            agent_status = true;
                            changed |= self.apply_report(report, &mut notices);
                        }
                        continue;
                    }
                    b"133;" => {
                        if text.split(';').next() == Some("A") {
                            changed |= self.observe_shell(false);
                        }
                        continue;
                    }
                    b"777;notify;" => text.split_once(';'),
                    b"99;" => text.split_once(';').map(|(_, msg)| ("终端通知", msg)),
                    _ => Some(("终端通知", text)),
                };
                if let Some((title, message)) = notice {
                    notices.push(json!({"terminal_id":self.tid, "title":title, "message":message,"state":"notify"}));
                }
            }
            self.tail = tail;
        }
        let suffix = &self.tail[self.tail.len().saturating_sub(chunk.len() + 384)..];
        if self.spec["kind"] != "jupyter" && suffix.contains(&b':') {
            let suffix = String::from_utf8_lossy(suffix);
            let text = ANSI.replace_all(&suffix, "");
            for m in URL.captures_iter(&text) {
                let Ok(port) = m[2].parse::<u16>() else {
                    continue;
                };
                let idx = m.get(2).unwrap().end();
                if port == 0
                    || text[idx..]
                        .chars()
                        .next()
                        .is_some_and(|c| !c.is_whitespace() && !"/?#,;".contains(c))
                {
                    continue;
                }
                let mut url = format!(
                    "{}://localhost:{port}",
                    m.get(1).map_or("http", |v| v.as_str()).to_ascii_lowercase()
                );
                if let Some(path) = m.get(3)
                    && !path.as_str().starts_with("//")
                    && text[..m.get(0).unwrap().start()].ends_with("[cmux preview]")
                {
                    url.push_str(path.as_str());
                }
                if !self.urls.contains(&url) {
                    self.urls.push(url);
                    if self.urls.len() > 8 {
                        self.urls.remove(0);
                    }
                    changed = true
                }
            }
        }
        self.tail.drain(..consumed);
        let keep = if self.tail.contains(&0x1b) { 8192 } else { 384 };
        if self.tail.len() > keep {
            self.tail.drain(..self.tail.len() - keep);
        }
        (changed, notices, agent_status)
    }
}
pub fn tab_name(text: &str) -> String {
    text.trim()
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(100)
        .collect::<String>()
        .trim()
        .to_owned()
}
pub fn frame(data: &[u8]) -> Result<Vec<u8>> {
    ensure!(data.len() <= 1024 * 1024, "终端输入过长");
    let mut v = (data.len() as u32).to_be_bytes().to_vec();
    v.extend_from_slice(data);
    Ok(v)
}

async fn pump(app: App, tid: String, generation: u64, mut stream: ChildStdout, child: &mut Child) {
    let start = std::time::Instant::now();
    let mut buf = [0; 16384];
    while let Ok(n) = stream.read(&mut buf).await {
        if n == 0 {
            break;
        }
        if !publish(&app, &tid, generation, &buf[..n]).await {
            return;
        }
    }
    let status = child.wait().await.ok().and_then(|v| v.code());
    let mut book = app.book.lock().await;
    let Some(t) = book
        .terms
        .get_mut(&tid)
        .filter(|v| v.generation == generation)
    else {
        return;
    };
    let lost = t.sync_remote(&app);
    app.remote.revoke(&tid);
    t.exit = status;
    t.writer = None;
    t.reset_activity();
    if start.elapsed().as_secs() >= 60 {
        t.retries = 0
    }
    if disconnected(&t.spec, status, lost) {
        schedule(&app, t);
    } else {
        t.state = "exited".into();
        t.detail.clear();
    }
    app.emit(json!({"type":"terminal","terminal":t.meta()}));
    book.save(&app);
}
async fn publish(app: &App, tid: &str, generation: u64, data: &[u8]) -> bool {
    let mut book = app.book.lock().await;
    let Some(term) = book
        .terms
        .get_mut(tid)
        .filter(|v| v.generation == generation)
    else {
        return false;
    };
    let (changed, notes, agent_status) = term.observe(data);
    if agent_status && term.spec["kind"] == "codex" {
        // The proxy sees the frame before the CLI renders it. Its event
        // may still be queued while this newer OSC report holds the book.
        app.remote.take_activity(tid);
    }
    let _ = term.output.send(Bytes::copy_from_slice(data));
    if changed {
        app.emit(json!({"type":"terminal","terminal":term.meta()}));
    }
    book.notify_all(app, notes);
    true
}
fn disconnected(spec: &Value, status: Option<i32>, upstream_lost: bool) -> bool {
    (spec["kind"] == "ssh" && status == Some(255))
        || (spec["kind"] == "codex"
            && upstream_lost
            && spec["thread_id"]
                .as_str()
                .is_some_and(|v| uuid::Uuid::parse_str(v).is_ok()))
}
pub fn schedule(app: &App, t: &mut Term) {
    if t.retries < 5 {
        let delay = 1 << t.retries;
        t.retries += 1;
        t.state = "reconnecting".into();
        t.detail = format!("连接中断，{delay} 秒后重试 ({}/5)", t.retries);
        let _ = app.retry.send((t.tid.clone(), t.generation, delay));
    } else {
        t.state = "failed".into();
        t.detail = "自动重连失败，请检查服务器和身份验证后重试".into();
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cli_titles_are_streamed_independently_of_saved_names_and_notifications() {
        let mut t = Term::new("w", json!({"kind":"shell","title":"PowerShell"}), 4096);
        for byte in "\x1b]0;采购退货 🧪\x1b\\".as_bytes() {
            assert!(t.observe(&[*byte]).1.is_empty());
        }
        assert_eq!(t.meta()["cli_title"], "采购退货 🧪");
        assert!(!t.observe("\x1b]0;采购退货 🧪\x07".as_bytes()).0);
        t.tab_name = "manual".into();
        let (changed, notes, _) =
            t.observe("\x1b]2;Lab\u{202e}\t<b>\x07\x1b]9;done\x07".as_bytes());
        assert!(changed);
        assert_eq!(notes.len(), 1);
        assert_eq!(t.meta()["cli_title"], "Lab<b>");
        assert_eq!(t.meta()["tab_name"], "manual");
        assert_eq!(t.meta()["title"], "PowerShell");
        assert_eq!(t.spec, json!({"kind":"shell","title":"PowerShell"}));
        assert!(t.observe(b"\x1b]0;\x07").0);
        assert_eq!(t.meta()["cli_title"], "");
        assert_eq!(tab_name(&"名".repeat(150)).chars().count(), 100);
    }

    #[test]
    fn trimmed_snapshot_retains_terminal_modes_at_the_boundary() {
        let mut term = Term::new("w", json!({"kind":"shell"}), 4);
        for byte in b"\x1b[?1h\x1b[?7;25ltest" {
            term.observe(&[*byte]);
        }
        let init = term.attach_meta(50000);
        assert_eq!(init["replay_modes"], json!([1]));
        assert_eq!(init["replay_modes_off"], json!([7, 25]));
        term.observe(b"\x1b[?1l\x1b[?7;25hdone");
        let init = term.attach_meta(50000);
        assert_eq!(init["replay_modes"], json!([]));
        assert_eq!(init["replay_modes_off"], json!([]));
        term.observe(b"\x1b[?7;25l\x1bcnext");
        assert_eq!(term.attach_meta(50000)["replay_modes_off"], json!([]));
    }

    #[test]
    fn resumed_codex_replaces_the_screen_but_keeps_previous_output() {
        let mut term = Term::new("w", json!({"kind":"codex"}), 4);
        term.observe(b"\x1b[?1049h\x1b[?1003h\x1b[?25lold screen");
        term.restored_output = Some("previous".into());
        term.encrypted = term.restored_output.clone();
        let old = term.attach_meta(50000);
        assert_eq!(old["replay_modes"], json!([1049, 1003]));
        term.resize(40, 100).unwrap();
        term.begin_codex_transcript(1024);
        let init = term.attach_meta(50000);
        assert_ne!(init["output_stream"], old["output_stream"]);
        assert_eq!(init["buffer_start"], 0);
        assert_eq!(init["buffer_length"], 0);
        assert_eq!(init["has_restored_output"], true);
        assert!(!term.dirty);
        assert_eq!(term.encrypted.as_deref(), Some("previous"));
        term.observe("表格内容".as_bytes());
        let next = term.attach_meta(50000);
        assert_eq!(next["output_stream"], init["output_stream"]);
        assert_eq!(next["replay_sizes"], json!([[0, 100, 40]]));
        assert!(term.buffer.replay_modes().is_empty());
        assert!(term.buffer.replay_modes_off().is_empty());
        assert!(term.dirty);
        assert_eq!(term.buffer.snapshot(1024).concat(), "表格内容".as_bytes());
    }

    #[test]
    fn replay_sizes_use_raw_offsets_and_survive_history_trimming() {
        let mut term = Term::new("w", json!({"kind":"codex"}), 1024);
        term.observe("中文".as_bytes());
        term.resize(36, 140).unwrap();
        term.resize(37, 150).unwrap();
        term.observe(b"abcd");
        term.observe(b"efgh");
        term.resize(24, 80).unwrap();
        term.observe(b"more");
        assert_eq!(
            term.attach_meta(50000)["replay_sizes"],
            json!([[0, 130, 35], [6, 150, 37], [14, 80, 24]])
        );
        term.buffer.set_limit(7);
        assert_eq!(
            term.attach_meta(50000)["replay_sizes"],
            json!([[11, 150, 37], [14, 80, 24]])
        );
        term.buffer.set_limit(1024);
        for i in 0..60 {
            term.resize(24, 100 + i).unwrap();
            term.observe(b"x");
        }
        assert_eq!(
            term.attach_meta(50000)["replay_sizes"][0],
            json!([11, 150, 37])
        );
        assert_eq!(term.replay_sizes.back(), Some(&(77, 159, 24)));
        for i in 0..MAX_REPLAY_SIZES {
            term.resize(24, 200 + i as u64).unwrap();
            term.observe(b"x");
        }
        assert_eq!(term.replay_sizes.len(), MAX_REPLAY_SIZES);
        assert_eq!(term.replay_sizes.front(), Some(&(78, 200, 24)));
    }

    #[test]
    fn only_a_saved_nonempty_codex_thread_starts_restoring() {
        let id = uuid::Uuid::new_v4().to_string();
        for (spec, expected) in [
            (json!({"kind":"codex","thread_id":id}), "restoring"),
            (
                json!({"kind":"codex","thread_id":id,"thread_empty":true}),
                "idle",
            ),
            (json!({"kind":"codex"}), "idle"),
            (json!({"kind":"codex","thread_id":"invalid"}), "idle"),
            (json!({"kind":"ssh","thread_id":id}), "idle"),
            (json!({"kind":"shell"}), "idle"),
        ] {
            let mut term = Term::new("w", spec, 1024);
            term.initial_state();
            assert_eq!(term.state, expected);
        }
    }
    #[test]
    fn activity_preserves_explicit_details_completion_and_notifications() {
        let mut term = Term::new(
            "w",
            json!({"kind":"codex","thread_id":uuid::Uuid::new_v4().to_string()}),
            1024,
        );
        term.writer = Some(mpsc::channel(1).0);
        term.initial_state();
        assert!(term.observe_codex(CodexActivity::Working));
        assert!(term.detail.is_empty());
        assert!(term.observe_codex(CodexActivity::Blocked));
        let approval = b"\x1b]7501;state=approval:app=codex\x07";
        assert_eq!(term.observe(approval).1.len(), 1);
        assert!(term.observe(approval).1.is_empty());
        term.observe(b"\x1b]7501;state=working:app=codex build\x07");
        assert!(!term.observe_codex(CodexActivity::Working));
        assert_eq!(term.detail, "build");
        term.observe(b"\x1b]7501;state=done:app=codex\x07");
        assert!(!term.observe_codex(CodexActivity::Idle));
        assert_eq!(term.state, "done");
        assert!(term.observe_codex(CodexActivity::Working));
        assert!(term.observe_codex(CodexActivity::Idle));
        assert_eq!(term.state, "idle");
        term.stop();
        assert!(!term.observe_codex(CodexActivity::Working));
        assert_eq!(term.state, "paused");
    }

    #[test]
    fn app_metadata_is_not_a_status_or_notification_message() {
        let mut t = Term::new("w", json!({"kind":"codex","title":"Codex"}), 1024);
        t.observe(b"\x1b]7501;state=working:ap");
        assert!(t.observe(b"p=codex\x1b\\").0);
        assert_eq!(t.state, "working");
        assert!(t.detail.is_empty());
        let (_, notes, _) = t.observe(b"\x1b]7501;state=done:app=codex\x07");
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0]["title"], "Codex");
        assert_eq!(notes[0]["message"], "");
        let (_, notes, _) = t.observe(b"\x1b]7501;state=approval:app=codex Check: build\x07");
        assert_eq!(t.state, "blocked");
        assert_eq!(t.detail, "Check: build");
        assert_eq!(notes[0]["message"], t.detail);
        t.stop();
        assert!(t.detail.is_empty());
    }

    #[test]
    fn probe_is_answered_once_and_only_root_program_reports_drive_the_tab() {
        let mut term = Term::new("w", json!({"kind":"shell","title":"PowerShell"}), 8192);
        term.initial_state();
        let (sender, mut reader) = mpsc::channel(4);
        term.writer = Some(sender);
        assert!(term.observe_shell(true));
        assert_eq!(term.meta()["activity_source"], "process");
        assert!(!term.observe(b"Worked for 12s - done\x1b]7501;?").0);
        assert!(reader.try_recv().is_err());
        assert!(!term.observe(b"\x1b\\\x1b[c").0);
        assert_eq!(
            reader.try_recv().unwrap(),
            frame(b"\x1b]7501;?:states=idle,working,done,blocked,error\x1b\\").unwrap()
        );
        assert!(reader.try_recv().is_err());

        assert!(term.observe(b"\x1b]7501;app=kimi-code:state=idle\x07").0);
        assert!(!term.observe_shell(true));
        assert_eq!(term.meta()["activity_source"], "program");
        assert_eq!(term.meta()["program"], "kimi-code");
        assert!(
            term.observe(b"\x1b]7501;state=working:app=kimi-code:msg=YnVpbGQ=\x07")
                .0
        );
        for body in [
            "state=done:id=worker/2",
            "id=child:state=clear",
            "state=blocked: id =bad id",
            "state=done:id=",
            "state=done:msg=Cg==",
            "state=error:title=!!!",
            "app=cli:state=unknown",
            "state=failed",
        ] {
            let (changed, notes, status) = term.observe(format!("\x1b]7501;{body}\x07").as_bytes());
            assert!(!changed && notes.is_empty() && !status, "{body}");
        }
        assert_eq!(term.state, "working");
        assert!(term.detail.is_empty());
        let (_, notes, _) = term.observe(b"\x1b]7501;state=blocked:app=kimi-code:kind=permission\x07\x1b]9;hello\x07\x1b]7501;state=done:app=kimi-code\x07");
        assert_eq!(
            notes.iter().map(|n| s(n, "state")).collect::<Vec<_>>(),
            ["blocked", "notify", "done"]
        );
        assert_eq!(term.state, "done");
        assert!(term.observe(b"\x1b]7501;state=clear\x07").0);
        assert_eq!(term.meta()["activity_source"], "terminal");
        assert!(term.meta()["program"].is_null());
    }

    #[test]
    fn hooks_do_not_duplicate_osc_or_cross_pty_lifetimes() {
        let mut term = Term::new("w", json!({"kind":"shell"}), 1024);
        let mut notes = vec![];
        let hook = |state| json!({"generation":3,"app":"claude-code","state":state});
        term.generation = 3;
        assert!(term.hook(&hook("working"), &mut notes).is_err());
        term.writer = Some(mpsc::channel(1).0);
        term.initial_state();
        assert!(term.hook(&hook("working"), &mut notes).unwrap());
        assert!(term.hook(&hook("blocked"), &mut notes).unwrap());
        assert!(!term.hook(&hook("blocked"), &mut notes).unwrap());
        assert!(
            term.observe(b"\x1b]7501;state=blocked:app=claude-code\x07")
                .1
                .is_empty()
        );
        assert!(term.hook(&hook("error"), &mut notes).unwrap());
        assert_eq!(notes.len(), 2);
        assert_eq!(term.state, "error");
        assert!(term.observe_shell(false));
        assert!(term.observe_shell(true));
        assert_eq!(term.meta()["activity_source"], "process");
        assert!(term.hook(&hook("idle"), &mut notes).unwrap());
        assert!(!term.observe_shell(true));
        assert!(term.hook(&hook("working"), &mut notes).unwrap());
        assert!(term.observe(b"\x1b]133;A\x07").0);
        assert_eq!(term.state, "idle");
        term.stop();
        term.writer = Some(mpsc::channel(1).0);
        term.initial_state();
        assert!(term.hook(&hook("done"), &mut notes).is_err());
        assert!(term.meta()["program"].is_null());
        assert_eq!(term.state, "idle");
    }

    #[test]
    fn shell_activity_does_not_override_agent_status_or_produce_notifications() {
        let mut t = Term::new("w", json!({"kind":"shell"}), 1024);
        t.state = "idle".into();
        assert!(t.observe_shell(true));
        assert!(!t.observe_shell(true));
        assert_eq!(t.meta()["state"], "working");
        assert!(t.observe_shell(false));
        assert_eq!(t.meta()["state"], "idle");
        assert!(t.detail.is_empty());
        assert!(t.observe_shell(true));
        for name in ["blocked", "working", "done"] {
            t.observe(format!("\x1b]7501;state={name} explicit\x07").as_bytes());
            assert!(!t.observe_shell(false));
            assert!(!t.observe_shell(true));
            assert_eq!(t.state, name);
            assert_eq!(t.detail, "explicit");
        }
    }

    #[test]
    fn explicit_input_and_approval_requests_share_the_waiting_state() {
        for name in ["waiting", "approval"] {
            let mut t = Term::new("w", json!({"kind":"shell"}), 1024);
            let event = format!("\x1b]7501;state={name} confirm\x07");
            assert_eq!(t.observe(event.as_bytes()).1.len(), 1);
            assert_eq!(t.state, "blocked");
            assert_eq!(t.detail, "confirm");
            assert!(!t.observe_shell(true));
            assert!(t.observe(event.as_bytes()).1.is_empty());
            t.mark_input();
            assert_eq!(t.state, "working");
        }
    }

    #[test]
    fn reconnect_needs_a_disconnected_remote_and_a_resumable_thread() {
        assert!(disconnected(&json!({"kind":"ssh"}), Some(255), false));
        assert!(!disconnected(&json!({"kind":"ssh"}), Some(0), false));
        assert!(!disconnected(&json!({"kind":"custom"}), Some(255), true));
        assert!(!disconnected(
            &json!({"kind":"codex","thread_id":"bad"}),
            Some(1),
            true
        ));
        let spec = json!({"kind":"codex","thread_id":uuid::Uuid::new_v4().to_string()});
        assert!(disconnected(&spec, None, true));
        assert!(!disconnected(&spec, None, false));
    }
    #[test]
    fn stream_decoder() {
        let mut t = Term::new("w", json!({"kind":"shell"}), 1024);
        t.observe(b"dev server: \x1b[36mhttp://local");
        t.observe(b"host:5173/demo\x1b[0m\n[cmux preview] http://localhost:8123/demo?test=1\n");
        assert_eq!(
            t.urls,
            ["http://localhost:5173", "http://localhost:8123/demo"]
        );
        t.observe(b"notlocalhost:3000\nlocalhost:77777\n\x1b]7501;sta");
        let (_, notes, _) = t.observe(b"te=blocked Wait\x07\x1b]777;notify;Title;test\x1b\\");
        assert_eq!(t.state, "blocked");
        assert_eq!(notes.len(), 2);
        assert_eq!(t.urls.len(), 2);
        assert!(t.observe(b"more").1.is_empty());
        assert!(t.resize(0, 0).is_err());
    }
}
