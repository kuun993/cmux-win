//! Each CLI receives a temporary local route. Only the configured remote
//! credential is sent upstream. Track selection metadata, never conversations.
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
pub(super) fn valid_thread(id: &str) -> bool {
    id.len() == 36
        && Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string().eq_ignore_ascii_case(id))
}

#[derive(Default)]
struct Tracker {
    pending: HashMap<Value, bool>,
    empty: Option<String>,
}
impl Tracker {
    fn observe(&mut self, text: &str, from_cli: bool) -> Option<(String, bool)> {
        if !from_cli && self.pending.is_empty() && self.empty.is_none() {
            return None;
        }
        let msg: Value = serde_json::from_str(text).ok()?;
        let method = field(&msg, "method");
        let params = &msg["params"];
        if !from_cli && method == "turn/started" {
            if self.empty.is_some() && self.empty.as_deref() == params["threadId"].as_str() {
                return self.empty.take().map(|id| (id, false));
            }
            return None;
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
                self.pending.insert(key.clone(), method == "thread/start");
            }
            return None;
        }
        if !method.is_empty() {
            return None;
        }
        let start = self.pending.remove(key)?;
        let thread = &msg["result"]["thread"];
        let id = thread["id"].as_str()?;
        if msg.get("error").is_some() || thread["ephemeral"] == true || !valid_thread(id) {
            return None;
        }
        let empty = start
            && thread["turns"]
                .as_array()
                .is_some_and(|turns| turns.is_empty());
        self.empty = empty.then(|| id.to_string());
        Some((id.to_owned(), empty))
    }
}

struct Route {
    remote: Remote,
    tid: String,
    route: String,
}

impl Route {
    fn change(&self, update: impl FnOnce(&mut Value) -> bool) {
        let mut state = self.remote.state.lock().unwrap();
        if let Some(session) = state.sessions.get_mut(&self.tid)
            && session.route == self.route
            && update(&mut session.changes)
        {
            let _ = self
                .remote
                .events
                .send(json!({"type":"session","tid":self.tid}));
        }
    }

    fn lost(&self, lost: bool) {
        self.change(|changes| {
            changes["upstream_lost"] = json!(lost);
            false
        });
    }

    fn observe(&self, tracker: &Mutex<Tracker>, text: &str, from_cli: bool) {
        if let Some((id, empty)) = tracker.lock().unwrap().observe(text, from_cli) {
            self.change(|changes| {
                if changes["thread_id"] == id && changes["thread_empty"] == empty {
                    return false;
                }
                changes["thread_id"] = json!(id);
                changes["thread_empty"] = json!(empty);
                true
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
type Upstream = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn connect(
    State(remote): State<Remote>,
    headers: HeaderMap,
    client: WebSocketUpgrade,
) -> Result<Response, Failure> {
    const FAILED: Failure = (StatusCode::BAD_GATEWAY, "Codex connection failed");
    const TOKEN_ERROR: Failure = (StatusCode::SERVICE_UNAVAILABLE, "Token file unavailable");
    let (profile, route) = remote.resolve_route(&headers)?;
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
        .max_frame_size(None)
        .max_message_size(None);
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
                    Frame::Text(text.to_string().into())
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
    fn only_selected_thread_marks_first_turn() {
        let mut t = Tracker::default();
        let request = json!({"id":0,"method":"thread/start","params":{"threadSource":"user","ephemeral":false}});
        let response = json!({"id":0,"result":{"thread":{"id":ID,"turns":[]}}});
        let turn = |id| json!({"method":"turn/started","params":{"threadId":id}}).to_string();
        assert!(t.observe(&request.to_string(), true).is_none());
        assert_eq!(
            t.observe(&response.to_string(), false),
            Some((ID.into(), true))
        );
        assert!(t.observe(&turn(OTHER), false).is_none());
        assert_eq!(t.observe(&turn(ID), false), Some((ID.into(), false)));
        assert!(t.observe(&turn(ID), false).is_none());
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
        assert_eq!(t.observe(&reply, false), Some((ID.into(), false)));
    }
}
