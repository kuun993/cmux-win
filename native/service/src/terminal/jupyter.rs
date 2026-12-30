//! Bridge the ordinary cmux input/resize stream to one Jupyter terminal.
//! A tab owns its connection, not the lifetime of the remote shell.
use super::*;
use crate::remote::jupyter::{Server, Socket, Transient, terminal_name};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::Message;

impl Term {
    pub(super) fn start_jupyter(&mut self, app: &App) -> Result<()> {
        let name = self
            .spec
            .get("jupyter_terminal")
            .map(terminal_name)
            .transpose()?
            .map(str::to_owned);
        app.remote.register(&self.tid, &self.spec)?;
        let server = app.remote.jupyter_server(&self.spec)?;
        let (cancel, closed) = oneshot::channel();
        self.cancel = Some(cancel);
        self.generation += 1;
        self.exit = None;
        self.tail.clear();
        self.cli_title.clear();
        self.reset_activity();
        self.state = "restoring".into();
        self.detail = "正在连接 Jupyter 终端".into();
        let (app, tid, generation) = (app.clone(), self.tid.clone(), self.generation);
        // start() is called with the workspace locked. No network I/O here.
        tokio::spawn(async move {
            let started = std::time::Instant::now();
            let result = tokio::select! {
                biased;
                _ = closed => return,
                r = run(&app, &tid, generation, server, name) => r,
            };
            let mut book = app.book.lock().await;
            let Some(t) = book
                .terms
                .get_mut(&tid)
                .filter(|t| t.generation == generation)
            else {
                return;
            };
            t.writer = None;
            t.cancel = None;
            t.reset_activity();
            if started.elapsed().as_secs() >= 60 {
                t.retries = 0;
            }
            match result {
                Ok(()) => {
                    t.state = "exited".into();
                    t.spec.as_object_mut().unwrap().remove("jupyter_terminal");
                    t.exit = Some(0);
                }
                Err(e) if e.is::<Transient>() && t.spec["jupyter_terminal"].is_string() => {
                    schedule(&app, t)
                }
                Err(e) => {
                    t.state = "failed".into();
                    t.detail = e.to_string();
                }
            }
            // Wake attached views so they can disable input while disconnected.
            t.output = broadcast::channel(64).0;
            app.emit(json!({"type":"terminal","terminal":t.meta()}));
            book.save(&app);
        });
        Ok(())
    }
}

async fn run(
    app: &App,
    tid: &str,
    generation: u64,
    server: Server,
    name: Option<String>,
) -> Result<()> {
    let reattaching = name.is_some();
    let name = match name {
        Some(name) => name,
        None => {
            let name = server.create().await?;
            let mut book = app.book.lock().await;
            let Some(t) = book
                .terms
                .get_mut(tid)
                .filter(|t| t.generation == generation)
            else {
                return Ok(());
            };
            // Commit the name before the handshake. A failed handshake must
            // reattach this exact terminal rather than spawn a second shell.
            t.spec["jupyter_terminal"] = json!(name);
            book.save(app);
            name
        }
    };
    let mut socket = server.connect(&name).await?;
    drop(server);
    let setup = timeout(Duration::from_secs(12), async {
        loop {
            let event = receive(&mut socket).await?;
            if !event.is_null() {
                return Ok::<_, anyhow::Error>(event);
            }
        }
    })
    .await
    .map_err(|_| Transient("Jupyter 终端握手超时"))??;
    ensure!(setup[0] == "setup", "Jupyter 终端握手无效");
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(16);
    let ((rows, cols), mut replay) = {
        let mut book = app.book.lock().await;
        let Some(t) = book
            .terms
            .get_mut(tid)
            .filter(|t| t.generation == generation)
        else {
            return Ok(());
        };
        t.writer = Some(tx);
        t.reset_activity();
        t.output = broadcast::channel(64).0;
        app.emit(json!({"type":"terminal","terminal":t.meta()}));
        let replay = if reattaching {
            t.buffer.snapshot(1024 * 1024)
        } else {
            Vec::new()
        };
        (t.dimensions, replay)
    };
    send(&mut socket, json!(["set_size", rows, cols, 0, 0])).await?;
    let mut timer = tokio::time::interval(Duration::from_secs(25));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    timer.tick().await;
    let mut waiting = false;
    loop {
        tokio::select! {
            input = rx.recv() => {
                let Some(frame) = input else { return Ok(()) };
                send(&mut socket, command(&frame)?).await?;
            },
            event = receive(&mut socket) => {
                let event = event?;
                waiting = false;
                if event[0] == "disconnect" { return Ok(()) }
                if event[0] == "stdout" {
                    let data = event[1].as_str().context("Jupyter 终端输出格式错误")?.as_bytes();
                    let skip = if replay.is_empty() { 0 } else {
                        overlap(&std::mem::take(&mut replay).concat(), data)
                    };
                    for chunk in data[skip..].chunks(16384) {
                        if !publish(app, tid, generation, chunk).await { return Ok(()) }
                    }
                }
            },
            _ = timer.tick() => {
                if waiting { return Err(Transient("Jupyter 终端连接超时").into()) }
                write(&mut socket, Message::Ping(Bytes::new())).await?;
                waiting = true;
            }
        }
    }
}

// Translate cmux-pty's framed resize or UTF-8 input at the transport boundary.
fn command(frame: &[u8]) -> Result<Value> {
    match frame {
        [0, 0, 0, 0, r1, r2, c1, c2] => {
            let rows = u16::from_be_bytes([*r1, *r2]);
            let cols = u16::from_be_bytes([*c1, *c2]);
            Ok(json!(["set_size", rows, cols, 0, 0]))
        }
        [_, _, _, _, bytes @ ..] => {
            let text = std::str::from_utf8(bytes).context("Jupyter 仅接受 UTF-8 输入")?;
            Ok(json!(["stdin", text]))
        }
        _ => bail!("Jupyter 输入格式错误"),
    }
}

async fn receive(socket: &mut Socket) -> Result<Value> {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => {
            serde_json::from_str(&text).context("Jupyter 终端消息格式错误")
        }
        Some(Ok(Message::Ping(_) | Message::Pong(_))) => Ok(Value::Null),
        _ => Err(Transient("Jupyter 终端连接已断开").into()),
    }
}

async fn write(socket: &mut Socket, message: Message) -> Result<()> {
    timeout(Duration::from_secs(10), socket.send(message))
        .await
        .map_err(|_| Transient("Jupyter 终端发送超时"))?
        .map_err(|_| Transient("Jupyter 终端发送失败").into())
}

async fn send(socket: &mut Socket, body: Value) -> Result<()> {
    write(socket, Message::Text(body.to_string().into())).await
}

// Terminado sends its recent read buffer as one stdout after setup. Match
// the longest prefix of that frame ending at our last byte in linear time.
// Never apply this to subsequent live frames, even if they repeat verbatim.
fn overlap(history: &[u8], data: &[u8]) -> usize {
    let n = history.len().min(data.len());
    if n == 0 {
        return 0;
    }
    let old = &history[history.len() - n..];
    let prefix = &data[..n];
    if old == prefix {
        return n;
    }
    let mut failure = vec![0; n];
    let mut k = 0;
    for i in 1..n {
        while k > 0 && prefix[k] != prefix[i] {
            k = failure[k - 1];
        }
        if prefix[k] == prefix[i] {
            k += 1;
        }
        failure[i] = k;
    }
    k = 0;
    for &byte in old {
        while k > 0 && prefix[k] != byte {
            k = failure[k - 1];
        }
        if prefix[k] == byte {
            k += 1;
        }
    }
    // Short accidental matches (e.g. CRLF) must not eat live output.
    if k >= 8 || k == n { k } else { 0 }
}
