use super::*;
use axum::routing::post;
use std::sync::atomic::{AtomicUsize, Ordering};

#[tokio::test]
async fn jupyter_reconnects_to_the_same_socket_target_without_replaying_old_output_or_commands() {
    let root = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let creates = Arc::new(AtomicUsize::new(0));
    let posts = creates.clone();
    let connects = Arc::new(AtomicUsize::new(0));
    let sockets = connects.clone();
    let upstream = Router::new()
        .route(
            "/user/demo/api/terminals",
            post(move |headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "token synthetic");
                posts.fetch_add(1, Ordering::SeqCst);
                Json(json!({"name":"17"}))
            }),
        )
        .route(
            "/user/demo/terminals/websocket/17",
            get(move |headers: HeaderMap, ws: WebSocketUpgrade| async move {
                assert_eq!(headers["authorization"], "token synthetic");
                ws.on_upgrade(move |mut socket| async move {
                    let step = sockets.fetch_add(1, Ordering::SeqCst);
                    socket.send(Message::Ping(Bytes::new())).await.unwrap();
                    socket
                        .send(Message::Text(r#"["setup",{}]"#.into()))
                        .await
                        .unwrap();
                    let text = if step == 0 {
                        "长会话 first prompt $ "
                    } else {
                        "长会话 first prompt $ 离线结果"
                    };
                    socket
                        .send(Message::Text(json!(["stdout", text]).to_string().into()))
                        .await
                        .unwrap();
                    let mut received = Vec::new();
                    while let Some(Ok(message)) = socket.recv().await {
                        let Message::Text(raw) = message else {
                            continue;
                        };
                        let value: Value = serde_json::from_str(&raw).unwrap();
                        received.push(value.clone());
                        if step == 0 && value[0] == "stdin" {
                            assert!(received.contains(&json!(["set_size", 39, 123, 0, 0])));
                            assert_eq!(value, json!(["stdin", "中文\r"]));
                            return;
                        }
                        if step == 1 && value[0] == "set_size" {
                            assert_eq!(value, json!(["set_size", 39, 123, 0, 0]));
                            socket
                                .send(Message::Text(r#"["disconnect",1]"#.into()))
                                .await
                                .unwrap();
                            return;
                        }
                    }
                })
            }),
        );
    tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let remote = Remote::load(root.path(), "test").unwrap();
    let url = format!("http://127.0.0.1:{}/api/config", {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = l.local_addr().unwrap();
        let router = remote.routes(SharedBook::default());
        tokio::spawn(async move { axum::serve(l, router).await.unwrap() });
        addr.port()
    });
    reqwest::Client::builder().no_proxy().build().unwrap().post(url).json(&json!({
        "profiles":[{"id":"jp","name":"Demo","jupyter_url":format!("http://127.0.0.1:{port}/user/demo/")}],
        "jupyter_auth":{"profile_id":"jp","token":"synthetic"}
    })).send().await.unwrap().error_for_status().unwrap();
    let (retry, mut attempts) = mpsc::unbounded_channel();
    let app = Arc::new(Server {
        paths: Paths {
            root: root.path().into(),
            data: root.path().into(),
            version: "test".into(),
            key: None,
            manual_only: true,
            port: 0,
        },
        instance: id("instance"),
        stopping: Default::default(),
        book: SharedBook::default(),
        remote,
        retry,
        events: broadcast::channel(16).0,
        worker: Worker::default(),
        quit: watch::channel(None).0,
        start: Instant::now(),
    });
    let mut events = app.events.subscribe();
    let result = app
        .book
        .lock()
        .await
        .route(
            &app,
            "POST",
            &["workspaces"],
            json!({"kind":"jupyter","profile_id":"jp"}),
        )
        .await
        .unwrap();
    let tid = s(&result["terminal"], "id");
    timeout(Duration::from_secs(5), async {
        while !app.book.lock().await.terms[tid].alive() {
            events.recv().await.unwrap();
        }
        let generation = app.book.lock().await.terms[tid].generation;
        incoming(
            &app,
            tid,
            generation,
            Message::Text(r#"{"type":"resize","rows":39,"cols":123}"#.into()),
        )
        .await
        .unwrap();
        app.send(tid, "中文\r".as_bytes(), false, Some(generation))
            .await
            .unwrap();
        let (tab, attempt, _) = attempts.recv().await.unwrap();
        assert_eq!(tab, tid);
        reconnect(app.clone(), tab, attempt, 0).await;
        while app.book.lock().await.terms[tid].state != "exited" {
            events.recv().await.unwrap();
        }
    })
    .await
    .unwrap();
    let book = app.book.lock().await;
    let term = &book.terms[tid];
    assert_eq!(
        term.buffer.snapshot(1024).concat(),
        "长会话 first prompt $ 离线结果".as_bytes()
    );
    assert_eq!(creates.load(Ordering::SeqCst), 1);
    assert_eq!(connects.load(Ordering::SeqCst), 2);
    assert!(attempts.try_recv().is_err());
}
