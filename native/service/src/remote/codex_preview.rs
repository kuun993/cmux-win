//! Interactive, loopback-only preview for a Codex profile without SSH or a file
//! service. A separate App Server connection owns each non-PTY command. Dropping
//! the connection cancels it without touching the user's terminal or thread.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Semaphore, SemaphorePermit},
    task::JoinSet,
    time::{Instant, sleep, sleep_until},
};
use tokio_tungstenite::tungstenite::Message;

// No shell, temporary files, interpolated source, or user-selected destination
// host. Only the validated decimal port is passed as a separate argument.
// stdout carries raw TCP bytes. stderr is reserved for the startup handshake.
const RELAY: &str = r#"
const net = require('node:net');
const socket = net.connect({ host: '127.0.0.1', port: Number(process.argv[1]) });
socket.once('connect', () => {
  process.stderr.write('CMUX_READY\n');
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.on('error', err => process.stderr.write('CMUX_' + err.code + '\n'));
socket.on('close', () => process.stdin.destroy());
process.stdout.on('error', () => socket.destroy());
process.stdin.on('error', () => socket.destroy());
"#;
const CONNECT: Duration = Duration::from_secs(12);
const IDLE: Duration = Duration::from_secs(600);
const LIFETIME: Duration = Duration::from_secs(1800);
const OUTPUT_LIMIT: usize = 128 << 20;
static CONNECTIONS: Semaphore = Semaphore::const_new(24);

struct Bridge {
    ws: proxy::Upstream,
    pid: String,
    _permit: SemaphorePermit<'static>,
}

fn execution_error(reply: &Value) -> anyhow::Error {
    if reply["error"]["code"] == -32601 {
        return anyhow!("远端 Codex 不支持 command/exec，请升级或使用 SSH 预览");
    }
    let message = field(&reply["error"], "message").to_ascii_lowercase();
    if [
        "permission denied",
        "operation not permitted",
        "forbidden",
        "sandbox",
    ]
    .iter()
    .any(|s| message.contains(s))
    {
        return anyhow!("远端 Codex 权限限制了预览，请使用已授权的 SSH 或文件服务");
    }
    // Do not propagate the upstream error, stderr, environment, or command.
    anyhow!("无法启动 Codex 预览，请检查远端 Node.js 和 command/exec 执行权限")
}

impl Bridge {
    async fn send(&mut self, id: u64, method: &str, params: Value) -> Result<()> {
        let frame = json!({"id":id,"method":method,"params":params});
        self.ws
            .send(Message::Text(frame.to_string().into()))
            .await
            .map_err(|_| anyhow!("发送 Codex 预览请求失败"))
    }

    async fn next(&mut self) -> Result<Value> {
        while let Some(Ok(frame)) = self.ws.next().await {
            if let Message::Text(text) = frame {
                return serde_json::from_str(&text).map_err(|_| anyhow!("Codex 预览响应无效"));
            }
        }
        bail!("Codex 预览连接已断开")
    }

    fn output(&self, msg: &Value) -> Result<Option<Vec<u8>>> {
        let params = &msg["params"];
        if msg["method"] != "command/exec/outputDelta" || params["processId"] != self.pid {
            return Ok(None);
        }
        ensure!(params["capReached"] != true, "预览输出超出上限");
        let data = STANDARD
            .decode(field(params, "deltaBase64"))
            .context("预览数据无效")?;
        Ok(Some(data))
    }

    async fn connect(p: &Profile, port: u16) -> Result<Self> {
        let permit = CONNECTIONS
            .try_acquire()
            .context("预览连接过多，请关闭不用的页面")?;
        let ws = proxy::open_upstream(p, Some(2 << 20))
            .await
            .map_err(|(status, reason)| match status {
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                    anyhow!("Codex 认证失败，请检查服务器令牌")
                }
                _ if reason == "Token file unavailable" => anyhow!("Codex 令牌文件不可用"),
                _ => anyhow!("无法连接 Codex 服务，请检查服务器配置"),
            })?;
        let mut bridge = Self {
            ws,
            pid: Uuid::new_v4().to_string(),
            _permit: permit,
        };
        bridge.send(1, "initialize", json!({
            "clientInfo":{"name":"cmux_preview","title":"cmux-win","version":env!("CARGO_PKG_VERSION")}
        })).await?;
        loop {
            let reply = bridge.next().await?;
            if reply["id"] == 1 && reply.get("method").is_none() {
                ensure!(reply["result"].is_object(), "Codex 预览初始化失败");
                break;
            }
        }
        bridge
            .ws
            .send(Message::Text(r#"{"method":"initialized"}"#.into()))
            .await
            .map_err(|_| anyhow!("Codex 预览初始化失败"))?;
        // Inherit server permissions. The command result arrives only on exit.
        bridge
            .send(
                2,
                "command/exec",
                json!({
                    "processId":bridge.pid, "command":["node","-e",RELAY,port.to_string()],
                    "tty":false, "streamStdin":true, "streamStdoutStderr":true,
                    "timeoutMs":LIFETIME.as_millis(), "outputBytesCap":OUTPUT_LIMIT,
                }),
            )
            .await?;
        let mut stderr = Vec::new();
        loop {
            let msg = bridge.next().await?;
            if msg["id"] == 2 && msg.get("method").is_none() {
                return Err(execution_error(&msg));
            }
            let Some(bytes) = bridge.output(&msg)? else {
                continue;
            };
            ensure!(
                msg["params"]["stream"] == "stderr" && stderr.len() + bytes.len() <= 8192,
                "Codex 预览启动响应异常"
            );
            stderr.extend(bytes);
            while let Some(end) = stderr.iter().position(|b| *b == b'\n') {
                let line = stderr.drain(..=end).collect::<Vec<_>>();
                match String::from_utf8_lossy(&line).trim() {
                    "CMUX_READY" => return Ok(bridge),
                    "CMUX_EPERM" | "CMUX_EACCES" => bail!(
                        "远端 Codex 不允许访问 127.0.0.1:{port}，请改用已授权的 SSH 或文件服务"
                    ),
                    "CMUX_ECONNREFUSED" => {
                        bail!("远端 127.0.0.1:{port} 拒绝连接，请检查服务是否在 Codex 所在环境监听")
                    }
                    s if s.starts_with("CMUX_") => bail!("远端无法连接 127.0.0.1:{port}"),
                    _ => {}
                }
            }
        }
    }

    async fn relay(mut self, mut socket: TcpStream) -> Result<()> {
        let mut buf = vec![0; 32 * 1024];
        let mut seq = 3u64;
        // Bound unacknowledged input while still draining responses and ping frames.
        let mut pending = std::collections::HashSet::new();
        loop {
            tokio::select! {
                size = socket.read(&mut buf), if pending.len() < 4 => {
                    let size = size?;
                    if size == 0 { break; }
                    self.send(seq, "command/exec/write", json!({
                        "processId":self.pid,"deltaBase64":STANDARD.encode(&buf[..size])
                    })).await?;
                    pending.insert(seq);
                    seq += 1;
                }
                frame = self.next() => {
                    let msg = frame?;
                    if let Some(id) = msg["id"].as_u64() && msg.get("method").is_none() {
                        if id == 2 || (pending.remove(&id) && !msg["result"].is_object()) {
                            break;
                        }
                    } else if let Some(bytes) = self.output(&msg)? && msg["params"]["stream"] == "stdout" {
                        socket.write_all(&bytes).await?;
                    }
                }
            }
        }
        Ok(())
    }
}

async fn connect(p: &Profile, port: u16) -> Result<Bridge> {
    timeout(CONNECT, Bridge::connect(p, port))
        .await
        .map_err(|_| anyhow!("连接 Codex 预览超时，请检查远端服务和端口 {port}"))?
}

async fn listen(listener: TcpListener, p: Profile, port: u16, initial: Bridge) {
    let mut clients = JoinSet::new();
    // Reuse the connection checked by the Open action, but never hand the
    // browser a stale socket after a delayed navigation.
    let mut first = Some(initial);
    let fresh_until = Instant::now() + Duration::from_secs(3);
    loop {
        tokio::select! {
            _ = sleep_until(fresh_until), if first.is_some() => first = None,
            _ = sleep(IDLE), if clients.is_empty() => break,
            Some(_) = clients.join_next(), if !clients.is_empty() => {},
            conn = listener.accept(), if clients.len() < 8 => {
                let Ok((mut socket, _)) = conn else {break};
                let profile = p.clone();
                let ready = first.take().filter(|_| Instant::now() < fresh_until);
                clients.spawn(async move {
                    let bridge = match ready {
                        Some(bridge) => Ok(bridge),
                        None => connect(&profile, port).await,
                    };
                    if let Ok(bridge) = bridge {
                        // Never append an HTTP error to a partial response or WebSocket.
                        let _ = timeout(LIFETIME, bridge.relay(socket)).await;
                    } else {
                        let _ = socket.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    }
                });
            }
        }
    }
}

pub(super) async fn open(remote: &Remote, p: Profile, port: u16, body: &Value) -> Reply {
    let consent = &body["codex"];
    let binding = json!([p.id, p.binding("codex").map_err(bad)?, port]);
    {
        let mut state = remote.state.lock().unwrap();
        state.forwards.retain(|_, entry| !entry.task.is_finished());
        if let Ok(lease) = Uuid::parse_str(field(consent, "lease"))
            && let Some(entry) = state.forwards.get(&(p.id.clone(), port, Some(lease)))
        {
            return Ok(Json(
                json!({"port":port,"local_port":entry.port,"lease":lease.to_string()}),
            ));
        }
        if consent.get("confirm").is_none() {
            return Ok(Json(json!({"confirm_codex":binding,"name":p.name})));
        }
        if consent["confirm"] != binding || !state.profiles.contains(&p) {
            return Err(bad("预览目标已变更，请重新确认"));
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(gateway)?;
    let local = listener.local_addr().map_err(gateway)?.port();
    let initial = connect(&p, port).await.map_err(gateway)?;
    let mut state = remote.state.lock().unwrap();
    if !state.profiles.contains(&p) {
        return Err(bad("服务器已变更，请重试"));
    }
    if state
        .forwards
        .keys()
        .filter(|(_, _, lease)| lease.is_some())
        .count()
        >= 16
    {
        return Err(bad("Codex 预览页面过多，请关闭不用的页面"));
    }
    let lease = Uuid::new_v4();
    let key = (p.id.clone(), port, Some(lease));
    let task = tokio::spawn(listen(listener, p, port, initial));
    state.forwards.insert(key, Forward { port: local, task });
    Ok(Json(
        json!({"port":port,"local_port":local,"lease":lease.to_string()}),
    ))
}

pub(super) async fn close(State(remote): State<Remote>, Json(body): Json<Value>) -> Reply {
    let lease = Uuid::parse_str(field(&body, "lease")).map_err(|_| bad("预览标识无效"))?;
    remote
        .state
        .lock()
        .unwrap()
        .forwards
        .retain(|(_, _, id), _| *id != Some(lease));
    Ok(Json(json!({"ok":true})))
}
