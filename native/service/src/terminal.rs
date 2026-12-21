use super::*;
use crate::{api::App, history::ANSI};
use bytes::Bytes;
use regex::Regex;
use std::sync::LazyLock;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, ChildStdout},
    sync::{broadcast, mpsc, oneshot},
    time::timeout,
};

static OSC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b\](7501;state=|9;|777;notify;|99;)([^\x07\x1b]*)(?:\x07|\x1b\\)").unwrap()
});
static URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[^\w./@-])(?:(https?)://)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):([0-9]{1,5})(/[A-Za-z0-9_./%+~-]{1,256})?").unwrap()
});
const LIMIT: usize = 512 * 1024;
pub struct Term {
    pub tid: String,
    pub wid: String,
    pub spec: Value,
    pub created: f64,
    pub buffer: Vec<u8>,
    pub state: String,
    pub detail: String,
    pub writer: Option<mpsc::Sender<Vec<u8>>>,
    pub output: broadcast::Sender<Bytes>,
    pub generation: u64,
    pub retries: u32,
    pub encrypted: Option<String>,
    pub dirty: bool,
    cancel: Option<oneshot::Sender<()>>,
    dimensions: (u16, u16),
    exit: Option<i32>,
    urls: Vec<String>,
    tail: String,
}
impl Term {
    pub fn new(wid: &str, spec: Value) -> Self {
        Self {
            tid: id("t"),
            wid: wid.to_owned(),
            spec,
            created: now(),
            buffer: vec![],
            state: "paused".into(),
            detail: String::new(),
            writer: None,
            output: broadcast::channel(64).0,
            generation: 0,
            retries: 0,
            encrypted: None,
            dirty: false,
            cancel: None,
            dimensions: (35, 130),
            exit: None,
            urls: vec![],
            tail: String::new(),
        }
    }
    pub fn alive(&self) -> bool {
        self.writer.is_some()
    }
    pub fn meta(&self) -> Value {
        json!({"id":self.tid,"workspace_id":self.wid,"title":s(&self.spec,"title"),"subtitle":s(&self.spec,"subtitle"),
 "kind":self.spec["kind"],"state":self.state,"state_detail":self.detail,"created_at":self.created,
 "alive":self.alive(),"preview_urls":self.urls,"spec":self.spec,"exitstatus":self.exit})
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
        self.state = "paused".into();
        self.retries = 0;
    }
    pub fn mark_input(&mut self) {
        self.tail.clear();
        self.state = "working".into();
        self.detail.clear()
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
        let mut spec = self.spec.clone();
        spec["_resume"] = json!(resume);
        spec["_retry"] = json!(self.retries > 0);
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
        let launch = frame(&serde_json::to_vec(&(
            argv,
            cwd,
            self.dimensions.0,
            self.dimensions.1,
            std::process::id(),
        ))?)?;
        let mut cmd = tokio::process::Command::new(app.paths.bin("pty"));
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor")
            .env("CMUX_WIN", "1");
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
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
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(16);
        let (cancel, closed) = oneshot::channel();
        self.cancel = Some(cancel);
        self.writer = Some(tx);
        // An open view on a restored, paused tab must reconnect too.
        self.output = broadcast::channel(64).0;
        self.generation += 1;
        self.exit = None;
        self.urls.clear();
        self.detail.clear();
        self.tail.clear();
        self.state = "idle".into();
        let writer = tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if stdin.write_all(&frame).await.is_err() {
                    break;
                }
            }
        });
        let (app, tid, generation) = (app.clone(), self.tid.clone(), self.generation);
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
    fn observe(&mut self, chunk: &[u8]) -> (bool, Vec<(String, String)>) {
        self.buffer.extend_from_slice(chunk);
        if self.buffer.len() > LIMIT {
            self.buffer.drain(..self.buffer.len() - LIMIT);
        }
        self.dirty = true;
        let mut changed = false;
        let mut notices = vec![];
        self.tail.push_str(&String::from_utf8_lossy(chunk));
        let mut consumed = 0;
        if self.tail.contains('\x1b') {
            for m in OSC.captures_iter(&self.tail) {
                consumed = m.get(0).unwrap().end();
                let text = m[2].trim();
                match &m[1] {
                    "7501;state=" => {
                        let i = text
                            .find(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                            .unwrap_or(text.len());
                        if i == 0 {
                            continue;
                        }
                        let name = if &text[..i] == "clear" {
                            "idle"
                        } else {
                            &text[..i]
                        };
                        let detail = text[i..].trim();
                        if name != self.state || detail != self.detail {
                            self.state = name.into();
                            self.detail = detail.into();
                            changed = true;
                            if matches!(name, "done" | "blocked") {
                                notices.push((s(&self.spec, "title").into(), detail.into()));
                            }
                        }
                    }
                    "777;notify;" => {
                        if let Some((title, msg)) = text.split_once(';') {
                            notices.push((title.into(), msg.into()))
                        }
                    }
                    "99;" => {
                        if let Some((_, msg)) = text.split_once(';') {
                            notices.push(("终端通知".into(), msg.into()))
                        }
                    }
                    _ => notices.push(("终端通知".into(), text.into())),
                }
            }
        }
        let suffix = &self.tail[self
            .tail
            .ceil_char_boundary(self.tail.len().saturating_sub(chunk.len() + 384))..];
        if suffix.contains(':') {
            let text = ANSI.replace_all(suffix, "");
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
        let keep = if self.tail.contains('\x1b') {
            8192
        } else {
            384
        };
        if self.tail.len() > keep {
            self.tail
                .drain(..self.tail.ceil_char_boundary(self.tail.len() - keep));
        }
        (changed, notices)
    }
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
        let mut book = app.book.lock().await;
        let Some(term) = book
            .terms
            .get_mut(&tid)
            .filter(|v| v.generation == generation)
        else {
            return;
        };
        let (changed, notes) = term.observe(&buf[..n]);
        let _ = term.output.send(Bytes::copy_from_slice(&buf[..n]));
        if changed {
            app.emit(json!({"type":"terminal","terminal":term.meta()}));
        }
        if !notes.is_empty() {
            let state = if matches!(term.state.as_str(), "done" | "blocked") {
                term.state.clone()
            } else {
                "notify".into()
            };
            for (title, message) in notes {
                book.notify(
                    &app,
                    &json!({"title":title,"message":message,"terminal_id":tid,"state":state}),
                );
            }
            book.save(&app);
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
    if start.elapsed().as_secs() >= 60 {
        t.retries = 0
    }
    if disconnected(&t.spec, status, lost) {
        schedule(&app, t);
    } else {
        t.state = "exited".into();
    }
    app.emit(json!({"type":"terminal","terminal":t.meta()}));
    book.save(&app);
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
        let mut t = Term::new("w", json!({"kind":"shell"}));
        t.observe(b"dev server: \x1b[36mhttp://local");
        t.observe(b"host:5173/demo\x1b[0m\n[cmux preview] http://localhost:8123/demo?test=1\n");
        assert_eq!(
            t.urls,
            ["http://localhost:5173", "http://localhost:8123/demo"]
        );
        t.observe(b"notlocalhost:3000\nlocalhost:77777\n\x1b]7501;sta");
        let (_, notes) = t.observe(b"te=blocked Wait\x07\x1b]777;notify;Title;test\x1b\\");
        assert_eq!(t.state, "blocked");
        assert_eq!(notes.len(), 2);
        assert_eq!(t.urls.len(), 2);
        assert!(t.observe(b"more").1.is_empty());
        assert!(t.resize(0, 0).is_err());
    }
}
