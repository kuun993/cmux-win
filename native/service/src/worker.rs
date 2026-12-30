//! The browser and workspace tools load on demand. A worker crash cancels
//! pending calls; only a new request can start a replacement process.
use super::*;
use crate::api::App;
use axum::{
    Json,
    body::Bytes,
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{Mutex, mpsc, oneshot},
    time::timeout,
};

struct Request {
    line: Value,
    reply: oneshot::Sender<Value>,
}
#[derive(Default)]
pub struct Worker(Mutex<Option<mpsc::Sender<Request>>>);

// Read the session identifiers already recorded by the Codex proxy or agent
// hooks. Never infer a session from a tab title, screen text or shell command.
fn team_sessions(book: &crate::book::Book) -> Value {
    let mut rows = Vec::new();
    for t in book.terms.values() {
        let mut saved = json!({});
        let (agent, session, directory) = match s(&t.spec, "kind") {
            "codex" => (
                "remote",
                if t.spec["thread_empty"] == true {
                    ""
                } else {
                    s(&t.spec, "thread_id")
                },
                s(&t.spec, "remote_cwd"),
            ),
            "shell" | "custom" if t.spec["shell_profile"] != "wsl" => {
                t.save_recovery(&mut saved);
                let r = &saved["recovery"];
                let agent = match s(r, "program") {
                    "kimi" | "kimi-code" => "kimi",
                    "codex" | "codex-cli" => "codex",
                    "claude" | "claude-code" => "claude",
                    "gemini" | "gemini-cli" => "gemini",
                    _ => continue,
                };
                (agent, s(r, "session_id"), s(r, "cwd"))
            }
            _ => continue,
        };
        let meta = t.meta();
        let title = [&t.tab_name, s(&meta, "cli_title"), s(&meta, "title")]
            .into_iter()
            .find(|name| !name.is_empty())
            .unwrap_or("");
        let workspace = book
            .ws
            .iter()
            .find(|ws| ws["id"] == t.wid)
            .map(|ws| s(ws, "name"));
        let session = terminal::valid_session(agent, session).then_some(session);
        let busy = matches!(
            t.state.as_str(),
            "working" | "blocked" | "restoring" | "reconnecting"
        );
        rows.push(json!({
            "terminal":t.tid,"workspace":workspace,"title":title,"directory":directory,
            "agent":agent,"session":session,"busy":busy,"profile":t.spec["profile_id"],
            "binding":t.spec["binding"]
        }));
    }
    Value::Array(rows)
}

async fn callback(app: &App, op: &str, body: &Value) -> Result<Value> {
    match op {
        "input" => {
            app.send(
                s(body, "terminal_id"),
                s(body, "data").as_bytes(),
                true,
                None,
            )
            .await?;
            Ok(json!({}))
        }
        "profiles" => Ok(app.remote.profiles()),
        "team-profiles" => Ok(app.remote.team_profiles()),
        "team-sessions" => Ok(team_sessions(&*app.book.lock().await)),
        "state" => Ok(app.book.lock().await.snapshot()),
        "notify" => {
            let mut book = app.book.lock().await;
            let n = book.notify(app, body);
            book.save(app);
            Ok(n)
        }
        "attach" | "launch" | "stop" | "finish" => app.book.lock().await.task(app, op, body).await,
        "broadcast" => {
            app.book.lock().await.changed(app);
            Ok(json!({}))
        }
        _ => bail!("Unknown internal method"),
    }
}
type Pending = Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

// Dedicated batch sessions use the same local proxy as terminal tabs. A
// crashed worker cannot leave registrations behind or lock profile editing.
fn team_route(app: &App, leases: &mut Vec<String>, body: &Value) -> Result<Value> {
    if let Some(key) = body["release"].as_str() {
        if let Some(index) = leases.iter().position(|id| id == key) {
            app.remote.unregister(&leases.swap_remove(index));
        }
        return Ok(json!({}));
    }
    ensure!(leases.len() < 8, "协作会话数已达上限");
    let spec = app.remote.spec(&json!({
        "kind":"codex","profile_id":body["profile_id"],"remote_cwd":body["cwd"]
    }))?;
    ensure!(
        spec["binding"] == body["binding"],
        "远程服务器已变化，请重新选择"
    );
    let lease = id("team:");
    let (_, secret) = app.remote.register(&lease, &spec)?;
    leases.push(lease.clone());
    Ok(json!({"lease":lease,"port":app.remote.proxy_port(),"route":secret}))
}

fn spawn(app: &App) -> Result<mpsc::Sender<Request>> {
    let p = &app.paths;
    let mut exe = p.root.join("node.exe");
    if !exe.is_file() && p.key.is_none() {
        exe = which::which("node")?;
    }
    let entry = if p.key.is_some() || p.root.join("worker.mjs").exists() {
        p.root.join("worker.mjs")
    } else {
        p.root.join("dist/worker.mjs")
    };
    ensure!(entry.is_file(), "请先运行 npm run build");
    let mut cmd = tokio::process::Command::new(exe);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd
        .arg(entry)
        .arg(&p.data)
        .arg(app.remote.port().to_string())
        .current_dir(&p.root)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let pending = Pending::default();
    let callbacks = pending.clone();
    let (requests, mut rx) = mpsc::channel::<Request>(16);
    let (answers, mut incoming) = mpsc::channel::<Value>(32);
    let weak = Arc::downgrade(app);
    tokio::spawn(async move {
        let mut seq = 0u64;
        let writer = async {
            loop {
                let msg = tokio::select! {
                    req = rx.recv() => {
                        let Some(req) = req else { break };
                        if req.reply.is_closed() { continue }
                        let mut line = req.line;
                        seq += 1;
                        line["id"] = json!(seq);
                        {
                            let mut map = pending.lock().unwrap();
                            map.retain(|_, v| !v.is_closed());
                            map.insert(seq, req.reply);
                        }
                        line
                    }
                    Some(answer) = incoming.recv() => answer
                };
                let mut data = serde_json::to_vec(&msg).unwrap();
                data.push(b'\n');
                if stdin.write_all(&data).await.is_err() {
                    break;
                }
            }
        };
        let mut leases = Vec::new();
        let reader = async {
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(mut v) = serde_json::from_str::<Value>(&line) else {
                    break;
                };
                if let Some(id) = v["id"].as_u64() {
                    if let Some(tx) = callbacks.lock().unwrap().remove(&id) {
                        let _ = tx.send(v);
                    }
                } else if let Some(call) = v["call"].as_u64() {
                    let Some(app) = Weak::upgrade(&weak) else {
                        break;
                    };
                    let tx = answers.clone();
                    let body = v["body"].take();
                    if s(&v, "method") == "team-route" {
                        let reply = match team_route(&app, &mut leases, &body) {
                            Ok(data) => json!({"call":call,"body":data}),
                            Err(e) => json!({"call":call,"error":e.to_string()}),
                        };
                        let _ = tx.send(reply).await;
                        continue;
                    }
                    tokio::spawn(async move {
                        let result = match callback(&app, s(&v, "method"), &body).await {
                            Ok(body) => json!({"call":call,"body":body}),
                            Err(e) => json!({"call":call,"error":e.to_string()}),
                        };
                        let _ = tx.send(result).await;
                    });
                }
            }
        };
        tokio::select! {
            _ = writer => {},
            _ = reader => {},
            _ = child.wait() => {}
        }
        if let Some(app) = Weak::upgrade(&weak) {
            for lease in leases {
                app.remote.unregister(&lease);
            }
        }
        drop(rx);
        pending.lock().unwrap().clear();
        drop(stdin);
        if timeout(Duration::from_secs(3), child.wait()).await.is_err() {
            let _ = child.kill().await;
        }
    });
    Ok(requests)
}
impl Worker {
    pub async fn close(&self) {
        self.0.lock().await.take();
    }
    pub async fn dispatch(
        &self,
        app: &App,
        method: &str,
        path: &str,
        headers: &HeaderMap,
        data: Bytes,
    ) -> Result<Response> {
        let mut fields = serde_json::Map::new();
        for (k, v) in headers {
            let key = k.as_str();
            if matches!(key, "origin" | "host" | "sec-fetch-site" | "content-type")
                || key.starts_with("x-cmux-")
            {
                fields.insert(key.into(), json!(v.to_str()?));
            }
        }
        let binary = fields
            .get("content-type")
            .and_then(Value::as_str)
            .is_some_and(|v| v.split(';').next() == Some("application/octet-stream"));
        let body = if binary {
            json!(STANDARD.encode(&data))
        } else if data.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(&data)?
        };
        let tx = {
            let mut slot = self.0.lock().await;
            if slot.as_ref().is_none_or(|v| v.is_closed()) {
                // A fresh installation has neither in-memory sessions nor a task file.
                // Do not start Node merely because the sidebar became visible.
                if path == "/api/team"
                    && method == "POST"
                    && body["op"] == "list"
                    && fields.contains_key("origin")
                    && fields.get("x-cmux-team").is_some_and(|v| v == "1")
                    && fields
                        .get("sec-fetch-site")
                        .is_none_or(|site| site == "same-origin")
                    && fields
                        .get("content-type")
                        .and_then(Value::as_str)
                        .is_some_and(|v| v.split(';').next() == Some("application/json"))
                    && !app.paths.data.join("tasks.json").try_exists()?
                {
                    return Ok(Json(json!({"entries":[]})).into_response());
                }
                *slot = Some(spawn(app)?);
            }
            slot.as_ref().unwrap().clone()
        };
        let line = json!({"input":{"method":method,"path":path,"headers":fields,"body":body},"binary":binary});
        let (reply, rx) = oneshot::channel();
        tx.try_send(Request { line, reply })
            .map_err(|_| anyhow::anyhow!("工作进程忙，请稍后重试"))?;
        let mut result = timeout(Duration::from_secs(110), rx)
            .await
            .context("请求超时")?
            .context("工作进程已退出")?;
        let mut response = if result["binary"] == true {
            STANDARD.decode(s(&result, "body"))?.into_response()
        } else {
            Json(result["body"].take()).into_response()
        };
        if let Some(n) = result["status"].as_u64() {
            *response.status_mut() = axum::http::StatusCode::from_u16(n.try_into()?)?;
        }
        if let Some(h) = result["headers"].as_object() {
            for (key, v) in h {
                response.headers_mut().insert(
                    axum::http::HeaderName::from_bytes(key.as_bytes())?,
                    v.as_str().context("header")?.parse()?,
                );
            }
        }
        Ok(response)
    }
}

#[cfg(test)]
mod team_tests {
    use super::*;
    #[test]
    fn session_list_uses_bound_threads_and_hook_ids_without_command_text() {
        let mut book = book::Book::default();
        let id = "79712469-a6e7-4869-813c-f74d288228ef";
        let mut remote = terminal::Term::new(
            "w",
            json!({"kind":"codex","profile_id":"peer",
            "binding":["app",443,"app",true],"thread_id":id,"remote_cwd":"/project"}),
            4096,
        );
        remote.state = "working".into();
        remote.tab_name = "Design".into();
        let mut local = terminal::Term::new(
            "w",
            json!({"kind":"custom","command":"do-not-export"}),
            4096,
        );
        local.load_recovery(&json!({"program":"kimi-code","session_id":format!("session_{id}")}));
        let mut shell = terminal::Term::new("w", json!({"kind":"shell"}), 4096);
        shell.load_recovery(&json!({"program":"codex","session_id":"untrusted"}));
        let ssh = terminal::Term::new("w", json!({"kind":"ssh","thread_id":id}), 4096);
        book.ws.push(json!({"id":"w","name":"Example"}));
        for term in [local, remote, shell, ssh] {
            book.terms.insert(term.tid.clone(), term);
        }
        for program in ["claude-code", "gemini-cli"] {
            let mut term = terminal::Term::new("w", json!({"kind":"shell"}), 4096);
            term.load_recovery(&json!({"program":program,"session_id":id}));
            book.terms.insert(term.tid.clone(), term);
        }
        let sessions = team_sessions(&book);
        assert_eq!(sessions.as_array().unwrap().len(), 5);
        assert!(!sessions.to_string().contains("do-not-export"));
        let find = |agent: &str| {
            sessions
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["agent"] == agent)
                .unwrap()
        };
        assert_eq!(find("kimi")["session"], format!("session_{id}"));
        assert!(find("codex")["session"].is_null());
        assert_eq!(find("claude")["session"], id);
        assert_eq!(find("gemini")["session"], id);
        let peer = find("remote");
        assert_eq!(peer["workspace"], "Example");
        assert_eq!(peer["title"], "Design");
        assert_eq!(peer["session"], id);
        assert_eq!(peer["profile"], "peer");
        assert_eq!(peer["busy"], true);
        assert_eq!(peer["directory"], "/project");
    }
}
