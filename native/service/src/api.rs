use super::*;
use crate::{book::Book, remote::Remote, worker::Worker};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        Path as RoutePath, Request, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header::CACHE_CONTROL},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use std::{sync::Arc, time::Instant};
use tokio::{
    net::TcpListener,
    sync::{Mutex, broadcast, mpsc, watch},
    time::timeout,
};
use tower_http::services::{ServeDir, ServeFile};
pub type App = Arc<Server>;
pub type SharedBook = Arc<Mutex<Book>>;
pub struct Server {
    pub paths: Paths,
    instance: String,
    stopping: std::sync::OnceLock<bool>,
    pub book: SharedBook,
    pub remote: Remote,
    pub retry: mpsc::UnboundedSender<(String, u64, u64)>,
    events: broadcast::Sender<String>,
    worker: Worker,
    quit: watch::Sender<Option<bool>>,
    start: Instant,
}
impl Server {
    pub fn emit(&self, value: Value) {
        let _ = self.events.send(value.to_string());
    }
    pub async fn send(
        &self,
        tid: &str,
        bytes: &[u8],
        review: bool,
        generation: Option<u64>,
    ) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        let (tx, gen_id) = {
            let b = self.book.lock().await;
            let t = b.terms.get(tid).context("终端不存在")?;
            ensure!(generation.is_none_or(|v| v == t.generation), "终端已切换");
            // A terminal emulator can answer a query from historical output after
            // exit. Dropping that reply keeps this read-only socket attached.
            if generation.is_some() && !t.alive() {
                return Ok(());
            }
            (t.writer.clone().context("终端未运行")?, t.generation)
        };
        timeout(Duration::from_secs(5), tx.send(terminal::frame(bytes)?))
            .await?
            .map_err(|_| anyhow::anyhow!("终端已关闭"))?;
        if review
            && let Some(t) = self
                .book
                .lock()
                .await
                .terms
                .get_mut(tid)
                .filter(|t| t.generation == gen_id)
        {
            t.mark_input();
            self.emit(json!({"type":"terminal","terminal":t.meta()}));
        }
        Ok(())
    }
}
fn error(status: StatusCode, msg: impl ToString) -> Response {
    (status, Json(json!({"error":msg.to_string()}))).into_response()
}
fn host_ok(h: &HeaderMap, port: u16) -> bool {
    let Some(host) = h.get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    if host != format!("127.0.0.1:{port}")
        && host != format!("localhost:{port}")
        && !(port == 80 && matches!(host, "localhost" | "127.0.0.1"))
    {
        return false;
    }
    if h.get_all("origin").iter().count() > 1 {
        return false;
    }
    h.get("origin")
        .is_none_or(|o| o.as_bytes() == format!("http://{host}").as_bytes())
}
async fn local(State(port): State<u16>, req: Request, next: Next) -> Response {
    if !host_ok(req.headers(), port) {
        return error(StatusCode::FORBIDDEN, "Local origin required");
    }
    // A different installation can take over the same loopback port while
    // WebView2 retains the profile. Never serve a cached workbench after that.
    let path = req.uri().path();
    let workbench = path == "/" || path.starts_with("/static/") || path.starts_with("/api/");
    let mut response = next.run(req).await;
    if workbench {
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}
async fn route(State(app): State<App>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path();
    let binary = parts
        .headers
        .get("content-type")
        .is_some_and(|v| v == "application/octet-stream");
    let limit = if path.starts_with("/api/files/") {
        if binary { 32 << 20 } else { 8 << 20 }
    } else {
        8 << 20
    };
    let Ok(bytes) = axum::body::to_bytes(body, limit).await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "请求过大");
    };
    match handle(&app, parts.method, parts.uri, parts.headers, bytes).await {
        Ok(resp) => resp,
        Err(e) => {
            let msg = e.to_string();
            let status = match msg.as_str() {
                "未知操作" | "工作区不存在" | "终端不存在" | "模板不存在" => {
                    StatusCode::NOT_FOUND
                }
                "终端未运行" | "请从任务面板确认启动" | "终端状态已改变，请刷新后重试" => {
                    StatusCode::CONFLICT
                }
                _ => StatusCode::BAD_REQUEST,
            };
            error(status, msg)
        }
    }
}
async fn handle(
    app: &App,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Response> {
    let path = uri.path();
    let Some(suffix) = path.strip_prefix("/api/") else {
        bail!("未知操作")
    };
    let parts = suffix.split('/').collect::<Vec<_>>();
    let method = method.as_str();
    if matches!(
        parts.first(),
        Some(&"browser" | &"tasks" | &"files" | &"team")
    ) {
        return app
            .worker
            .dispatch(app, method, path, &headers, bytes)
            .await;
    }
    let body = if bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&bytes)?
    };
    ensure!(body.is_object(), "需要 JSON 对象");
    let v = match (method, parts.as_slice()) {
        ("GET", ["ready"]) => {
            json!({"app":"cmux-win","version":app.paths.version,"instance":app.instance})
        }
        ("GET", ["update"]) => update::status(&app.paths),
        ("POST", ["update"]) => {
            ensure!(
                headers
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.split(';').next())
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json")),
                "需要 application/json"
            );
            let paths = app.paths.clone();
            // Keep the installer and its exclusive lock alive if the UI closes.
            tokio::spawn(async move { update::request(&paths, &body).await }).await??
        }
        ("GET", ["status"]) => {
            let mut v = app.remote.status().await;
            let b = app.book.lock().await;
            v["sessions"] = json!(b.terms.len());
            v["workspaces"] = json!(b.ws.len());
            v["pty_backend"] = json!("rust");
            v["proxy_port"] = json!(app.remote.proxy_port());
            v
        }
        ("GET", ["resources"]) => {
            let b = app.book.lock().await;
            let terms = b.terms.values();
            json!({
                "uptime": app.start.elapsed().as_secs(),
                "process_id": std::process::id(),
                "alive": terms.clone().filter(|t| t.alive()).count(),
                "total": b.terms.len(),
                "buffers": terms.clone().map(|t| t.buffer.len()).sum::<usize>(),
                "forwards": app.remote.forward_count(),
                "reconnecting": terms.filter(|t| t.state == "reconnecting").count(),
                "memory": memory()
            })
        }
        ("POST", ["terminals", tid, "codex-history"]) => {
            app.remote.codex_history(tid, &body).await?
        }
        ("GET", ["terminals", tid, "output"]) => {
            let mut tail = 65536;
            let mut strip = false;
            for (k, v) in url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()) {
                match &*k {
                    "tail" => tail = v.parse()?,
                    "strip" => strip = v == "1",
                    _ => {}
                }
            }
            let (state, chunks) = {
                let b = app.book.lock().await;
                let t = b.terms.get(*tid).context("终端不存在")?;
                (t.state.clone(), t.buffer.snapshot(tail))
            };
            let raw = String::from_utf8(chunks.concat())
                .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
            let text = if strip {
                history::ANSI.replace_all(&raw, "").into_owned()
            } else {
                raw
            };
            json!({"state":state,"text":text})
        }
        ("POST", ["terminals", tid, "input"]) => {
            app.send(tid, s(&body, "data").as_bytes(), false, None)
                .await?;
            json!({"ok":true})
        }
        ("POST", ["shutdown" | "restart"]) => {
            let restart = suffix == "restart";
            // Multiple windows can request a restart during the response grace period.
            let pending = app.stopping.set(restart).is_err();
            if pending {
                ensure!(app.stopping.get() == Some(&restart), "服务正在执行其他操作");
            } else {
                let quit = app.quit.clone();
                tokio::spawn(async move {
                    sleep(Duration::from_millis(100)).await;
                    let _ = quit.send(Some(restart));
                });
            }
            json!({"ok":true,"instance":app.instance,"pending":pending})
        }
        _ => {
            app.book
                .lock()
                .await
                .route(app, method, &parts, body)
                .await?
        }
    };
    Ok(Json(v).into_response())
}
#[cfg(windows)]
fn memory() -> usize {
    use windows_sys::Win32::System::{
        ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        Threading::GetCurrentProcess,
    };
    let mut counters = PROCESS_MEMORY_COUNTERS::default();
    // SAFETY: the buffer is writable and the length is exactly its allocated size.
    unsafe {
        GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut counters,
            size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        );
    }
    counters.WorkingSetSize
}
#[cfg(not(windows))]
fn memory() -> usize {
    fs::read_to_string("/proc/self/status")
        .unwrap_or_default()
        .lines()
        .find_map(|v| {
            v.strip_prefix("VmRSS:")?
                .split_whitespace()
                .next()?
                .parse::<usize>()
                .ok()
        })
        .unwrap_or(0)
        * 1024
}
async fn ws_state(State(app): State<App>, upgrade: WebSocketUpgrade) -> Response {
    upgrade.on_upgrade(move |socket| watch_state(app, socket))
}
async fn watch_state(app: App, mut socket: WebSocket) {
    let mut rx = app.events.subscribe();
    let mut quit = app.quit.subscribe();
    let mut initial = true;
    loop {
        if initial {
            let state = {
                let book = app.book.lock().await;
                rx = rx.resubscribe();
                book.snapshot()
            };
            let event = json!({"type":"state","state":state}).to_string();
            if socket.send(Message::Text(event.into())).await.is_err() {
                break;
            }
            initial = false;
        }
        tokio::select! {
            result = rx.recv() => match result {
                Ok(msg) => if socket.send(Message::Text(msg.into())).await.is_err() { break },
                Err(broadcast::error::RecvError::Lagged(_)) => initial = true,
                Err(_) => break,
            },
            event = socket.recv() => if !matches!(event, Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Text(_) | Message::Binary(_)))) { break },
            _ = quit.changed() => break,
        }
    }
}

async fn ws_term(
    State(app): State<App>,
    RoutePath(tid): RoutePath<String>,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !app.book.lock().await.terms.contains_key(&tid) {
        return error(StatusCode::NOT_FOUND, "终端不存在");
    }
    upgrade
        .max_message_size(1 << 20)
        .on_upgrade(move |ws| stream(app, tid, ws))
}
async fn stream(app: App, tid: String, mut ws: WebSocket) {
    let (init, mut replay, mut position, mut rx, generation) = {
        let book = app.book.lock().await;
        let Some(t) = book.terms.get(&tid) else {
            return;
        };
        (
            json!({"type":"init","terminal":t.attach_meta(app.remote.scrollback())}).to_string(),
            t.buffer.snapshot(t.buffer.len()),
            t.buffer.end(),
            t.output.subscribe(),
            t.generation,
        )
    };
    if ws.send(Message::Text(init.into())).await.is_err() {
        return;
    }
    let mut quit = app.quit.subscribe();
    loop {
        for chunk in replay.drain(..) {
            if ws.send(Message::Binary(chunk)).await.is_err() {
                return;
            }
        }
        tokio::select! {
            _ = quit.changed() => break,
            data = rx.recv() => match data {
                Ok(chunk) => {
                    position += chunk.len() as u64;
                    if ws.send(Message::Binary(chunk)).await.is_err() { break }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    // A large replay can outlast the live broadcast queue. Catch
                    // up exactly once from the first unsent byte when retained.
                    let book = app.book.lock().await;
                    let Some(t) = book.terms.get(&tid).filter(|t| t.generation == generation) else { break };
                    if position < t.buffer.start() { break }
                    replay = t.buffer.snapshot((t.buffer.end() - position) as usize);
                    position = t.buffer.end();
                    rx = t.output.subscribe();
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
            msg = ws.recv() => {
                let Some(Ok(msg)) = msg else { break };
                if incoming(&app, &tid, generation, msg).await.is_err() { break }
            }
        }
    }
}
async fn incoming(app: &App, tid: &str, generation: u64, msg: Message) -> Result<()> {
    match msg {
        Message::Text(text) => {
            let Ok(data) = serde_json::from_str::<Value>(&text) else {
                return Ok(());
            };
            match s(&data, "type") {
                "input" => {
                    app.send(tid, s(&data, "data").as_bytes(), false, Some(generation))
                        .await?
                }
                "resize" => {
                    let writer = {
                        let mut book = app.book.lock().await;
                        let t = book
                            .terms
                            .get_mut(tid)
                            .filter(|t| t.generation == generation)
                            .context("终端已切换")?;
                        let Ok(frame) = t.resize(
                            data["rows"].as_u64().unwrap_or(35),
                            data["cols"].as_u64().unwrap_or(130),
                        ) else {
                            return Ok(());
                        };
                        t.writer.clone().map(|tx| (tx, frame))
                    };
                    if let Some((tx, frame)) = writer {
                        timeout(Duration::from_secs(5), tx.send(frame)).await??;
                    }
                }
                _ => {}
            }
        }
        Message::Binary(b) => app.send(tid, &b, false, Some(generation)).await?,
        Message::Ping(_) | Message::Pong(_) => {}
        Message::Close(_) => bail!("closed"),
    }
    Ok(())
}

async fn reconnect(app: App, tid: String, generation: u64, delay: u64) {
    sleep(Duration::from_secs(delay)).await;
    if app.quit.borrow().is_some() {
        return;
    }
    let mut book = app.book.lock().await;
    let Some(term) = book
        .terms
        .get_mut(&tid)
        .filter(|t| t.generation == generation && !t.alive() && t.state == "reconnecting")
    else {
        return;
    };
    if term.start(&app, None, true).await.is_err() {
        terminal::schedule(&app, term);
        app.emit(json!({"type":"terminal","terminal":term.meta()}));
        return;
    }
    // Asynchronous Jupyter connections and resumed Codex threads have
    // their own acknowledgement and timeout.
    if term.state == "restoring" {
        app.emit(json!({"type":"terminal","terminal":term.meta()}));
        return;
    }
    // Spawning the local SSH/Codex process is not a successful connection.
    // Avoid announcing "idle" between short attempts. Never override a newer
    // process, a disconnect, or an explicit status reported by the agent.
    let attempt = term.generation;
    term.state = "reconnecting".into();
    term.detail = format!("正在重连 ({}/5)", term.retries);
    app.emit(json!({"type":"terminal","terminal":term.meta()}));
    drop(book);
    sleep(Duration::from_secs(1)).await;
    let mut book = app.book.lock().await;
    if let Some(term) = book.terms.get_mut(&tid)
        && term.generation == attempt
        && term.alive()
        && term.state == "reconnecting"
    {
        term.state = "idle".into();
        term.detail.clear();
        app.emit(json!({"type":"terminal","terminal":term.meta()}));
    }
}
fn update_activity(app: &App, term: &mut terminal::Term, session_changed: bool) {
    let changed = app
        .remote
        .take_activity(&term.tid)
        .is_some_and(|activity| term.observe_codex(activity));
    // A new thread may have exactly the same activity as its predecessor.
    if changed || session_changed {
        app.emit(json!({"type":"terminal","terminal":term.meta()}));
    }
}
async fn remote_event(app: &App, event: Value) {
    match s(&event, "type") {
        "session" | "activity" => {
            if s(&event, "tid").starts_with("team:") {
                return;
            }
            let mut book = app.book.lock().await;
            if event["type"] == "session" {
                book.save(app);
            }
            if let Some(term) = book.terms.get_mut(s(&event, "tid")) {
                update_activity(app, term, event["type"] == "session");
            }
        }
        _ => app.emit(event),
    }
}
async fn checkpoint(app: &App, wake: bool, save: bool) {
    let mut book = app.book.lock().await;
    if wake {
        app.emit(json!({"type":"wake"}));
        for t in book
            .terms
            .values_mut()
            .filter(|v| !v.alive() && v.state == "failed" && v.retries > 0)
        {
            t.retries = 0;
            terminal::schedule(app, t);
        }
    }
    if save
        && app.remote.config()["restore_history"] == true
        && book.terms.values().any(|t| t.dirty)
    {
        book.save(app);
    }
}
async fn maintenance(
    app: App,
    mut retry: mpsc::UnboundedReceiver<(String, u64, u64)>,
    mut events: broadcast::Receiver<Value>,
) {
    let mut timer = tokio::time::interval(Duration::from_secs(3));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut previous = Instant::now();
    let mut ticks = 0;
    let mut quit = app.quit.subscribe();
    loop {
        tokio::select! {
            _ = quit.changed() => return,
            Some((tid, generation, delay)) = retry.recv() => {
                tokio::spawn(reconnect(app.clone(), tid, generation, delay));
            }
            event = events.recv() => match event {
                Ok(event) => remote_event(&app, event).await,
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    let mut book = app.book.lock().await;
                    book.save(&app);
                    for term in book.terms.values_mut() {
                        let codex = term.spec["kind"] == "codex";
                        update_activity(&app, term, codex);
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return,
            },
            _ = timer.tick() => {
                ticks = (ticks + 1) % 5;
                checkpoint(&app, previous.elapsed().as_secs() > 10, ticks == 0).await;
                terminal::refresh_previews(&app).await;
                previous = Instant::now();
            }
        }
    }
}

pub async fn serve(paths: Paths) -> Result<()> {
    let remote = Remote::load(&paths.data, &paths.version)?;
    let listener = TcpListener::bind(("127.0.0.1", remote.port())).await?;
    let _lock = acquire(&paths.data.join("server.lock"), "工作区目录已有服务在使用")?;
    let (retry, retries) = mpsc::unbounded_channel();
    let (quit, mut stop) = watch::channel(None);
    let app = Arc::new(Server {
        paths,
        instance: id("service"),
        stopping: Default::default(),
        remote,
        retry,
        quit,
        book: SharedBook::default(),
        worker: Worker::default(),
        events: broadcast::channel(128).0,
        start: Instant::now(),
    });
    app.remote.start_proxy().await;
    // A fast upstream can reply while other restored PTYs are still starting.
    let remote_events = app.remote.subscribe();
    app.book.lock().await.restore(&app).await;
    let root = &app.paths.root;
    let static_dir = root.join("static");
    let router = Router::new()
        .route("/ws/state", get(ws_state))
        .route("/ws/terminal/{tid}", get(ws_term))
        .route("/ws/{tid}", get(ws_term))
        .route_service("/favicon.ico", ServeFile::new(root.join("cmux-win.ico")))
        .nest_service(
            "/static",
            ServeDir::new(&static_dir).append_index_html_on_directories(false),
        )
        .route_service("/", ServeFile::new(static_dir.join("index.html")))
        .fallback(route)
        .with_state(app.clone())
        .merge(app.remote.routes(app.book.clone()))
        .layer(middleware::from_fn_with_state(app.remote.port(), local));
    let ready = app.paths.data.join("server.ready");
    atomic(&ready, std::process::id().to_string().as_bytes())?;
    tokio::spawn(maintenance(app.clone(), retries, remote_events));
    let mut shutdown = stop.clone();
    let svc = axum::serve(listener, router).with_graceful_shutdown(async move {
        let _ = shutdown.changed().await;
    });
    let mut service = std::pin::pin!(std::future::IntoFuture::into_future(svc));
    let completed = tokio::select! {
        _ = stop.changed() => false,
        _ = tokio::signal::ctrl_c() => { let _ = app.quit.send(Some(false)); false },
        result = &mut service => { result?; true }
    };
    if !completed {
        let _ = timeout(Duration::from_secs(3), &mut service).await;
    }
    let _ = fs::remove_file(ready);
    app.worker.close().await;
    {
        let mut book = app.book.lock().await;
        book.save(&app);
        for term in book.terms.values_mut() {
            term.stop();
        }
    }
    sleep(Duration::from_millis(120)).await;
    if *stop.borrow() == Some(true) {
        app.paths.detach("restart-service")?;
    }
    Ok(())
}

#[cfg(test)]
mod jupyter_tests;
