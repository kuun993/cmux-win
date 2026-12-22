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
        let tx = {
            let mut slot = self.0.lock().await;
            if slot.as_ref().is_none_or(|v| v.is_closed()) {
                *slot = Some(spawn(app)?);
            }
            slot.as_ref().unwrap().clone()
        };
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
