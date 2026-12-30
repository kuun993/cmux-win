//! Each CLI receives a temporary local route. Only the configured remote
//! credential is sent upstream. Track selection and activity, never conversations.
use super::*;
use axum::{
    extract::ws::{Message, WebSocket, WebSocketUpgrade},
    http::{HeaderMap, header},
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Error, Message as Frame, client::IntoClientRequest, protocol::WebSocketConfig},
};

pub(super) const ROUTE_ENV: &str = "CMUX_WIN_CODEX_ROUTE";
pub(crate) fn valid_thread(id: &str) -> bool {
    id.len() == 36
        && Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string().eq_ignore_ascii_case(id))
}

#[derive(Default)]
struct Tracker {
    pending: HashMap<Value, PendingSelection>,
    selected: Option<Selection>,
}

struct PendingSelection {
    start: bool,
    resume: Option<String>,
    activity: Option<CodexActivity>,
}

struct Selection {
    id: String,
    empty: bool,
    activity: CodexActivity,
    turn: Option<String>,
}

fn activity(status: &Value) -> Option<CodexActivity> {
    match field(status, "type") {
        "idle" => Some(CodexActivity::Idle),
        "active" => {
            let waiting = status["activeFlags"].as_array().is_some_and(|flags| {
                flags
                    .iter()
                    .any(|flag| flag == "waitingOnApproval" || flag == "waitingOnUserInput")
            });
            Some(if waiting {
                CodexActivity::Blocked
            } else {
                CodexActivity::Working
            })
        }
        _ => None,
    }
}

impl Tracker {
    fn notification(&mut self, method: &str, params: &Value) -> Option<&Selection> {
        let thread_id = params["threadId"].as_str()?;
        // Some servers send a status notification before acknowledging
        // resume. Do not publish it until the requested thread is selected.
        if method == "thread/status/changed" && !self.pending.is_empty() {
            let status = activity(&params["status"])?;
            for pending in self.pending.values_mut() {
                if pending.resume.as_deref() == Some(thread_id) {
                    pending.activity = Some(status);
                }
            }
        }
        let selected = self.selected.as_mut()?;
        if thread_id != selected.id {
            return None;
        }
        let turn = params["turn"]["id"].as_str();
        let was_empty = selected.empty;
        let next = match method {
            "thread/status/changed" => {
                let status = activity(&params["status"])?;
                // The server often emits idle immediately after turn/completed.
                // The service may not have consumed the completion yet.
                if status == CodexActivity::Idle
                    && matches!(
                        selected.activity,
                        CodexActivity::Done | CodexActivity::Error
                    )
                {
                    return None;
                }
                status
            }
            "turn/started" => {
                selected.empty = false;
                // A resumed blocked turn may be replayed after its status,
                // including when the response omitted the turn history.
                let same_turn =
                    selected.turn.is_none() || turn.is_none() || selected.turn.as_deref() == turn;
                if let Some(id) = turn {
                    selected.turn = Some(id.to_owned());
                }
                if same_turn && selected.activity == CodexActivity::Blocked {
                    CodexActivity::Blocked
                } else {
                    CodexActivity::Working
                }
            }
            "turn/completed" => {
                if selected.turn.is_some() && selected.turn.as_deref() != turn {
                    return None;
                }
                match params["turn"]["status"].as_str() {
                    Some("completed") => CodexActivity::Done,
                    Some("failed") => CodexActivity::Error,
                    _ => CodexActivity::Idle,
                }
            }
            _ => return None,
        };
        if method == "turn/completed" {
            selected.turn = None;
        }
        if selected.activity == next && selected.empty == was_empty {
            return None;
        }
        selected.activity = next;
        Some(selected)
    }

    fn observe(&mut self, text: &str, from_cli: bool) -> Option<&Selection> {
        // Skip streamed text/tool deltas without allocating their JSON trees.
        if !from_cli
            && self.pending.is_empty()
            && (self.selected.is_none()
                || !["thread/status/changed", "turn/started", "turn/completed"]
                    .iter()
                    .any(|method| text.contains(method)))
        {
            return None;
        }
        let msg: Value = serde_json::from_str(text).ok()?;
        let method = field(&msg, "method");
        let params = &msg["params"];
        if !from_cli && !method.is_empty() {
            if msg.get("id").is_some() {
                return None;
            }
            return self.notification(method, params);
        }
        let key = &msg["id"];
        if !key.is_i64() && !key.is_u64() && !key.is_string() {
            return None;
        }
        if from_cli {
            if matches!(method, "thread/start" | "thread/resume" | "thread/fork")
                && (params["ephemeral"].is_null() || params["ephemeral"] == false)
                && (params["threadSource"].is_null() || params["threadSource"] == "user")
            {
                self.pending.insert(
                    key.clone(),
                    PendingSelection {
                        start: method == "thread/start",
                        resume: params["threadId"]
                            .as_str()
                            .filter(|id| method == "thread/resume" && valid_thread(id))
                            .map(str::to_owned),
                        activity: None,
                    },
                );
            }
            return None;
        }
        let pending = self.pending.remove(key)?;
        let thread = &msg["result"]["thread"];
        let id = thread["id"].as_str()?;
        if msg.get("error").is_some()
            || thread["ephemeral"] == true
            || !valid_thread(id)
            || pending
                .resume
                .is_some_and(|expected| !id.eq_ignore_ascii_case(&expected))
        {
            return None;
        }
        let turns = thread["turns"].as_array();
        let running = turns
            .and_then(|turns| turns.last())
            .filter(|turn| turn["status"] == "inProgress");
        // The current status wins over the history snapshot. Older servers
        // only provide turns, or acknowledge selection without any status.
        let activity = activity(&thread["status"]).or(pending.activity).unwrap_or(
            if thread["status"].is_null() && running.is_some() {
                CodexActivity::Working
            } else {
                CodexActivity::Idle
            },
        );
        self.selected = Some(Selection {
            id: id.to_owned(),
            empty: pending.start && turns.is_some_and(Vec::is_empty),
            activity,
            turn: running
                .filter(|_| activity != CodexActivity::Idle)
                .and_then(|turn| turn["id"].as_str())
                .map(str::to_owned),
        });
        self.selected.as_ref()
    }
}

struct Route {
    team_cwd: Option<String>,
    remote: Remote,
    tid: String,
    route: String,
}

impl Route {
    fn change(&self, update: impl FnOnce(&mut Session) -> Option<&'static str>) {
        let mut state = self.remote.state.lock().unwrap();
        if let Some(session) = state.sessions.get_mut(&self.tid)
            && session.route == self.route
            && let Some(kind) = update(session)
        {
            let _ = self.remote.events.send(json!({"type":kind,"tid":self.tid}));
        }
    }

    fn lost(&self, lost: bool) {
        self.change(|session| {
            session.changes["upstream_lost"] = json!(lost);
            None
        });
    }

    fn observe(&self, tracker: &Mutex<Tracker>, text: &str, from_cli: bool) {
        if let Some(selected) = tracker.lock().unwrap().observe(text, from_cli) {
            self.change(|session| {
                session.activity = Some(selected.activity);
                let changes = &mut session.changes;
                if changes["thread_id"] == selected.id && changes["thread_empty"] == selected.empty
                {
                    return Some("activity");
                }
                changes["thread_id"] = json!(selected.id);
                changes["thread_empty"] = json!(selected.empty);
                Some("session")
            });
        }
    }
}

impl Remote {
    pub async fn start_proxy(&self) {
        let Ok(listener) = TcpListener::bind(("127.0.0.1", self.proxy_port)).await else {
            self.state.lock().unwrap().proxy_error = Some(format!(
                "Codex 代理端口 {} 不可用，请更换端口并重启服务",
                self.proxy_port
            ));
            return;
        };
        let app = Router::new()
            .route("/", get(connect))
            .with_state(self.clone());
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
    }

    fn resolve_route(&self, headers: &HeaderMap) -> Result<(Profile, Option<Route>), Failure> {
        const BLOCKED: Failure = (StatusCode::UNAUTHORIZED, "Unknown terminal");
        if headers.contains_key(header::ORIGIN) {
            return Err(BLOCKED);
        }
        let mut state = self.state.lock().unwrap();
        // Legacy clients without a route can address only the default endpoint.
        let Some(auth) = headers.get(header::AUTHORIZATION) else {
            return Ok((state.profiles[0].clone(), None));
        };
        let token = auth
            .to_str()
            .ok()
            .and_then(|s| s.strip_prefix("Bearer "))
            .filter(|s| !s.is_empty())
            .ok_or(BLOCKED)?;
        let (tid, session) = state
            .sessions
            .iter()
            .find(|(_, s)| s.route == token)
            .ok_or(BLOCKED)?;
        let profile = state
            .profiles
            .iter()
            .find(|p| p.id == session.profile_id)
            .ok_or(BLOCKED)?;
        if profile.binding("codex").ok().as_ref() != Some(&session.binding) {
            return Err((StatusCode::CONFLICT, "Server changed"));
        }
        let profile = profile.clone();
        let route = Route {
            team_cwd: session.team_cwd.clone(),
            remote: self.clone(),
            tid: tid.clone(),
            route: token.into(),
        };
        let retry = session.retry;
        state.sessions.get_mut(&route.tid).unwrap().changes["upstream_lost"] = json!(retry);
        Ok((profile, Some(route)))
    }
}

type Failure = (StatusCode, &'static str);
pub(super) type Upstream = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn connect(
    State(remote): State<Remote>,
    headers: HeaderMap,
    client: WebSocketUpgrade,
) -> Result<Response, Failure> {
    let (profile, route) = remote.resolve_route(&headers)?;
    let upstream = open_upstream(&profile, None).await?;
    Ok(client
        .max_message_size(usize::MAX)
        .max_frame_size(usize::MAX)
        .on_upgrade(move |socket| async move {
            if let Some(r) = &route {
                r.lost(false);
            }
            relay(socket, upstream, route).await;
        }))
}

pub(super) async fn open_upstream(
    profile: &Profile,
    limit: Option<usize>,
) -> Result<Upstream, Failure> {
    const FAILED: Failure = (StatusCode::BAD_GATEWAY, "Codex connection failed");
    const TOKEN_ERROR: Failure = (StatusCode::SERVICE_UNAVAILABLE, "Token file unavailable");
    let scheme = if profile.tls { "wss" } else { "ws" };
    let url = format!("{scheme}://{}/", profile.authority());
    let mut request = url.into_client_request().map_err(|_| FAILED)?;
    request.headers_mut().insert(
        header::HOST,
        profile.remote_ingress_host.parse().map_err(|_| FAILED)?,
    );
    let token = profile.token().map_err(|_| TOKEN_ERROR)?;
    let mut bearer =
        header::HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| TOKEN_ERROR)?;
    bearer.set_sensitive(true);
    request.headers_mut().insert(header::AUTHORIZATION, bearer);
    let cfg = WebSocketConfig::default()
        .max_frame_size(limit)
        .max_message_size(limit);
    let upstream = match timeout(
        Duration::from_secs(15),
        connect_async_with_config(request, Some(cfg), true),
    )
    .await
    {
        Ok(Ok((up, _))) => up,
        Ok(Err(Error::Http(resp)))
            if resp.status().is_client_error() || resp.status().is_server_error() =>
        {
            return Err((resp.status(), "Codex handshake failed"));
        }
        _ => return Err(FAILED),
    };
    Ok(upstream)
}

// codex exec --remote rejects -C. Set the server-side working directory
// only for dedicated team routes, never for an interactive terminal.
fn team_request(text: &str, cwd: &str) -> Option<String> {
    let mut request: Value = serde_json::from_str(text).ok()?;
    if !matches!(
        field(&request, "method"),
        "thread/start" | "thread/resume" | "turn/start"
    ) {
        return None;
    }
    request["params"]
        .as_object_mut()?
        .insert("cwd".into(), json!(cwd));
    Some(request.to_string())
}

async fn relay(client: WebSocket, upstream: Upstream, route: Option<Route>) {
    let (mut cli_out, mut cli_in) = client.split();
    let (mut up_out, mut up_in) = upstream.split();
    let tracker = Mutex::<Tracker>::default();
    let from_cli = async {
        while let Some(Ok(msg)) = cli_in.next().await {
            let frame = match msg {
                Message::Text(text) => {
                    if let Some(r) = &route {
                        r.observe(&tracker, &text, true);
                    }
                    let data = route
                        .as_ref()
                        .and_then(|r| r.team_cwd.as_deref())
                        .and_then(|cwd| team_request(&text, cwd))
                        .unwrap_or_else(|| text.to_string());
                    Frame::Text(data.into())
                }
                Message::Binary(bytes) => Frame::Binary(bytes),
                Message::Close(_) => break,
                Message::Ping(_) | Message::Pong(_) => continue,
            };
            if up_out.send(frame).await.is_err() {
                return true;
            }
        }
        false
    };
    let from_upstream = async {
        while let Some(Ok(msg)) = up_in.next().await {
            let frame = match msg {
                Frame::Text(text) => {
                    if let Some(r) = &route {
                        r.observe(&tracker, &text, false);
                    }
                    Message::Text(text.to_string().into())
                }
                Frame::Binary(bytes) => Message::Binary(bytes),
                Frame::Close(frame) => {
                    return frame.is_none_or(|f| !matches!(u16::from(f.code), 1000 | 1001));
                }
                _ => continue,
            };
            if cli_out.send(frame).await.is_err() {
                return false;
            }
        }
        true
    };
    // A simultaneous local quit always wins. Set the reconnect flag before
    // dropping the socket so the PTY exit handler sees the correct reason.
    let lost = tokio::select! {biased;end=from_cli=>end,end=from_upstream=>end};
    if let Some(r) = &route {
        r.lost(lost);
    }
    let _ = timeout(Duration::from_secs(1), async {
        tokio::join!(cli_out.close(), up_out.close())
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "019c6e27-e55b-73d1-87d8-4e01f1f75043";
    const OTHER: &str = "019c7714-3b77-74d1-9866-e1f484aae2ab";
    #[test]
    fn team_directory_is_applied_only_to_start_and_resume_requests() {
        for method in ["thread/start", "thread/resume", "turn/start"] {
            let mut request =
                json!({"id":1,"method":method,"params":{"cwd":"C:/local","threadId":ID}});
            let changed = team_request(&request.to_string(), "/remote/project").unwrap();
            request["params"]["cwd"] = json!("/remote/project");
            assert_eq!(serde_json::from_str::<Value>(&changed).unwrap(), request);
        }
        assert!(team_request(r#"{"method":"thread/read","params":{}}"#, "/other").is_none());
        assert!(team_request(r#"{"method":"turn/start","params":[]}"#, "/other").is_none());
        assert!(team_request("unparsed", "/other").is_none());
    }
    #[test]
    fn only_selected_thread_marks_first_turn() {
        let mut t = Tracker::default();
        let request = json!({"id":0,"method":"thread/start","params":{"threadSource":"user","ephemeral":false}});
        let response = json!({"id":0,"result":{"thread":{"id":ID,"turns":[]}}});
        let turn = |id| json!({"method":"turn/started","params":{"threadId":id}}).to_string();
        assert!(t.observe(&request.to_string(), true).is_none());
        let started = t.observe(&response.to_string(), false).unwrap();
        assert_eq!(started.id, ID);
        assert!(started.empty);
        assert_eq!(started.activity, CodexActivity::Idle);
        assert!(t.observe(&turn(OTHER), false).is_none());
        let active = t.observe(&turn(ID), false).unwrap();
        assert_eq!(active.id, ID);
        assert!(!active.empty);
        assert_eq!(active.activity, CodexActivity::Working);
        assert!(t.observe(&turn(ID), false).is_none());
    }
    #[test]
    fn resumed_status_precedes_history_and_legacy_uses_only_the_last_turn() {
        use CodexActivity::*;
        let mut t = Tracker::default();
        for (data, expected) in [
            (
                json!({"status":{"type":"active","activeFlags":[]}}),
                Working,
            ),
            (
                json!({"status":{"type":"active","activeFlags":["waitingOnApproval"]}}),
                Blocked,
            ),
            (
                json!({"status":{"type":"active","activeFlags":["waitingOnUserInput"]}}),
                Blocked,
            ),
            (
                json!({"status":{"type":"idle"},"turns":[{"status":"inProgress"}]}),
                Idle,
            ),
            (
                json!({"turns":[{"status":"inProgress"},{"status":"completed"}]}),
                Idle,
            ),
            (
                json!({"turns":[{"status":"completed"},{"status":"inProgress"}]}),
                Working,
            ),
            (json!({}), Idle),
        ] {
            t.observe(r#"{"id":"resume","method":"thread/resume"}"#, true);
            let mut thread = data;
            thread["id"] = json!(ID);
            let reply = json!({"id":"resume","result":{"thread":thread}});
            let state = t.observe(&reply.to_string(), false).unwrap();
            assert_eq!(state.activity, expected);
            assert!(!state.empty);
        }
    }
    #[test]
    fn notifications_are_scoped_to_the_current_thread_and_turn() {
        let mut t = Tracker::default();
        t.observe(r#"{"id":0,"method":"thread/resume"}"#, true);
        let reply = json!({"id":0,"result":{"thread":{"id":ID,"turns":[{"id":"a","status":"inProgress"}]}}});
        t.observe(&reply.to_string(), false).unwrap();
        let status = |id, kind| {
            json!({"method":"thread/status/changed","params":{
                "threadId":id,"status":{"type":kind,"activeFlags":["waitingOnApproval"]}
            }})
            .to_string()
        };
        let turn = |method, id| {
            json!({"method":method,"params":{"threadId":ID,"turn":{"id":id}}}).to_string()
        };
        assert!(t.observe(&status(OTHER, "active"), false).is_none());
        assert!(t.observe(&status(ID, "active"), true).is_none());
        assert_eq!(
            t.observe(&status(ID, "active"), false).unwrap().activity,
            CodexActivity::Blocked
        );
        assert!(t.observe(&status(ID, "notLoaded"), false).is_none());
        assert!(t.observe(&turn("turn/started", "a"), false).is_none());
        assert_eq!(
            t.observe(&turn("turn/started", "b"), false)
                .unwrap()
                .activity,
            CodexActivity::Working
        );
        assert!(t.observe(&turn("turn/completed", "a"), false).is_none());
        assert_eq!(
            t.observe(&turn("turn/completed", "b"), false)
                .unwrap()
                .activity,
            CodexActivity::Idle
        );
        assert!(t.observe(&status(ID, "idle"), false).is_none());
    }
    #[test]
    fn live_turn_results_distinguish_success_failure_and_interruption() {
        let mut tracker = Tracker::default();
        tracker.observe(r#"{"id":0,"method":"thread/resume"}"#, true);
        let reply = json!({"id":0,"result":{"thread":{"id":ID}}});
        tracker.observe(&reply.to_string(), false).unwrap();
        for (status, expected) in [
            ("completed", CodexActivity::Done),
            ("failed", CodexActivity::Error),
            ("interrupted", CodexActivity::Idle),
        ] {
            let mut event =
                json!({"method":"turn/started","params":{"threadId":ID,"turn":{"id":status}}});
            tracker.observe(&event.to_string(), false).unwrap();
            event["method"] = json!("turn/completed");
            event["params"]["turn"]["status"] = json!(status);
            assert_eq!(
                tracker.observe(&event.to_string(), false).unwrap().activity,
                expected
            );
            let idle = json!({"method":"thread/status/changed","params":{
                "threadId":ID,"status":{"type":"idle"}
            }});
            assert!(tracker.observe(&idle.to_string(), false).is_none());
            assert_eq!(tracker.selected.as_ref().unwrap().activity, expected);
        }
    }
    #[test]
    fn early_status_is_only_applied_after_matching_resume_succeeds() {
        let mut t = Tracker::default();
        let request = json!({"id":0,"method":"thread/resume","params":{"threadId":ID}});
        let status = json!({"method":"thread/status/changed","params":{"threadId":ID,
            "status":{"type":"active","activeFlags":["waitingOnApproval"]}}});
        for id in [OTHER, ID] {
            t.observe(&request.to_string(), true);
            assert!(t.observe(&status.to_string(), false).is_none());
            let reply = json!({"id":0,"result":{"thread":{"id":id}}});
            let observed = t.observe(&reply.to_string(), false);
            assert_eq!(
                observed.map(|s| s.activity),
                (id == ID).then_some(CodexActivity::Blocked)
            );
        }
    }
    #[test]
    fn replayed_turn_start_cannot_clear_a_resumed_approval() {
        let mut t = Tracker::default();
        t.observe(r#"{"id":0,"method":"thread/resume"}"#, true);
        let reply = json!({"id":0,"result":{"thread":{"id":ID,
            "status":{"type":"active","activeFlags":["waitingOnApproval"]},"turns":[]}}});
        assert_eq!(
            t.observe(&reply.to_string(), false).unwrap().activity,
            CodexActivity::Blocked
        );
        let start = json!({"method":"turn/started","params":{"threadId":ID,"turn":{"id":"a"}}});
        assert!(t.observe(&start.to_string(), false).is_none());
        assert_eq!(
            t.selected.as_ref().unwrap().activity,
            CodexActivity::Blocked
        );
        let granted = json!({"method":"thread/status/changed","params":{"threadId":ID,
            "status":{"type":"active","activeFlags":[]}}});
        assert_eq!(
            t.observe(&granted.to_string(), false).unwrap().activity,
            CodexActivity::Working
        );
    }
    #[test]
    fn ignore_notifications_background_ephemeral_and_error() {
        let mut t = Tracker::default();
        let reply = json!({"id":0,"result":{"thread":{"id":ID}}}).to_string();
        for req in [
            json!({"method":"thread/read","id":0}),
            json!({"method":"thread/start","id":0,"params":{"ephemeral":true}}),
            json!({"method":"thread/start","id":0,"params":{"threadSource":"thread_title"}}),
        ] {
            t.observe(&req.to_string(), true);
            assert!(t.observe(&reply, false).is_none());
        }
        for bad in [
            json!({"id":0,"error":{}}),
            json!({"id":0,"result":{"thread":{"id":OTHER,"ephemeral":true}}}),
        ] {
            t.observe(r#"{"id":0,"method":"thread/resume"}"#, true);
            assert!(t.observe(&bad.to_string(), false).is_none());
            assert!(t.observe(&reply, false).is_none());
        }
        t.observe(r#"{"id":0,"method":"thread/fork"}"#, true);
        assert!(
            t.observe(r#"{"method":"thread/started","id":0}"#, false)
                .is_none()
        );
        let selected = t.observe(&reply, false).unwrap();
        assert_eq!(selected.id, ID);
        assert!(!selected.empty);
    }
}
