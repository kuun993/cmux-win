//! Read a single page on demand. Never replay conversation text into the PTY
//! or add it to the proxy's session state, events, or persisted terminal output.
use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::Message;

impl Remote {
    fn history_target(&self, tid: &str, thread: &str) -> Result<(Profile, String)> {
        let state = self.state.lock().unwrap();
        let session = state.sessions.get(tid).context("终端不存在")?;
        ensure!(
            !session.route.is_empty()
                && valid_thread(thread)
                && session.changes["thread_id"] == thread,
            "Codex 会话已变化或尚未就绪"
        );
        let profile = state.profile(&json!(session.profile_id))?;
        ensure!(profile.binding("codex")? == session.binding, "服务器已变更");
        Ok((profile.clone(), session.route.clone()))
    }

    pub async fn codex_history(&self, tid: &str, body: &Value) -> Result<Value> {
        let thread = field(body, "thread_id");
        let cursor = &body["cursor"];
        ensure!(
            cursor.is_null() || cursor.as_str().is_some_and(|s| s.len() <= 4096),
            "分页参数无效"
        );
        let (profile, route) = self.history_target(tid, thread)?;
        let page = timeout(Duration::from_secs(12), read_page(&profile, thread, cursor))
            .await
            .context("读取会话记录超时")??;
        // The terminal could have switched threads or restarted during the read.
        ensure!(
            self.history_target(tid, thread)?.1 == route,
            "Codex 终端已重启"
        );
        Ok(page)
    }
}

async fn rpc(ws: &mut proxy::Upstream, id: u8, method: &str, params: Value) -> Result<Value> {
    let request = json!({"id":id,"method":method,"params":params});
    ws.send(Message::Text(request.to_string().into()))
        .await
        .map_err(|_| anyhow!("读取会话记录失败"))?;
    while let Some(Ok(frame)) = ws.next().await {
        if let Message::Text(text) = frame {
            let mut reply: Value = serde_json::from_str(&text).context("会话记录响应无效")?;
            if reply["id"] == id && reply.get("method").is_none() {
                if method == "thread/turns/list" && reply["error"]["code"] == -32601 {
                    return Ok(Value::Null);
                }
                ensure!(reply["result"].is_object(), "Codex 服务未返回会话记录");
                return Ok(reply["result"].take());
            }
        }
    }
    bail!("会话记录连接已关闭")
}

async fn read_page(profile: &Profile, thread: &str, cursor: &Value) -> Result<Value> {
    let mut ws = proxy::open_upstream(profile, Some(8 << 20))
        .await
        .map_err(|_| anyhow!("无法连接 Codex 服务"))?;
    rpc(&mut ws, 1, "initialize", json!({
        "clientInfo":{"name":"cmux_history","title":"cmux-win","version":env!("CARGO_PKG_VERSION")}
    })).await?;
    ws.send(Message::Text(r#"{"method":"initialized"}"#.into()))
        .await
        .map_err(|_| anyhow!("初始化失败"))?;
    let mut page = rpc(
        &mut ws,
        2,
        "thread/turns/list",
        json!({
            "threadId":thread,"sortDirection":"desc","limit":6,"itemsView":"summary","cursor":cursor
        }),
    )
    .await?;
    // Older servers can only read a whole thread. Keep the same frame limit
    // and only fall back on method-not-found, never an authorization error.
    if page.is_null() && cursor.is_null() {
        let mut read = rpc(
            &mut ws,
            3,
            "thread/read",
            json!({
                "threadId":thread,"includeTurns":true
            }),
        )
        .await?;
        ensure!(read["thread"]["id"] == thread, "会话记录不匹配");
        let mut turns = read["thread"]["turns"].take();
        turns.as_array_mut().context("会话记录格式无效")?.reverse();
        page = json!({});
        page["data"] = turns;
    }
    let _ = ws.close(None).await;

    let turns = page["data"].as_array().context("会话记录格式无效")?;
    let mut messages = Vec::new();
    for turn in turns.iter().rev() {
        for item in turn["items"].as_array().into_iter().flatten() {
            let (role, text) = match field(item, "type") {
                "userMessage" => {
                    let parts = item["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|part| part["type"] == "text")
                        .map(|part| field(part, "text"))
                        .collect::<Vec<_>>();
                    ("user", parts.join("\n"))
                }
                "agentMessage" => ("assistant", field(item, "text").to_owned()),
                _ => continue,
            };
            if !text.trim().is_empty() {
                messages.push(json!({"role":role,"text":text}));
            }
        }
    }
    Ok(json!({"messages":messages,"cursor":page["nextCursor"].as_str()}))
}
