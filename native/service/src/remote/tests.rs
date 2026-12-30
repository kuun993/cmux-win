use super::*;
use axum::{
    body::Bytes,
    extract::{
        Query, WebSocketUpgrade,
        ws::{CloseFrame, Message},
    },
    http::{HeaderMap, header},
    routing::put,
};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Error, Message as Frame, client::IntoClientRequest},
};

fn fixture(root: &Path, api_port: u16) -> Remote {
    let token = root.join("fixture");
    fs::write(&token, "test-only\n").unwrap();
    let config = json!({
        "profiles":[
            {"id":"dev","name":"Dev","ssh_target":"user@devbox","ssh_port":2202,"tmux":true},
            {"id":"api","name":"API","remote_host":"127.0.0.1","remote_port":api_port,
             "remote_ingress_host":"app.test","files_host":"files.test",
             "token_file":token,"tls":false,"default_remote_cwd":"/work","upload_dir":"/uploads"}
        ],"active_profile":"dev"
    });
    fs::write(root.join("config.json"), config.to_string()).unwrap();
    Remote::load(root, "test").unwrap()
}

async fn serve(app: Router) -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    port
}

#[test]
fn reject_unsafe_or_inconsistent_profiles() {
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), 8123);
    for (key, invalid) in [
        ("ssh_target", json!("-oBadOption")),
        ("ssh_target", json!("box\ncmd")),
        ("ssh_target", json!("name@box@host")),
        ("ssh_port", json!(70000)),
        ("id", json!("default")),
        ("id", json!("api")),
        ("tmux", json!(1)),
        ("unknown", json!(0)),
    ] {
        let mut cfg = remote.config();
        cfg["profiles"][0][key] = invalid;
        assert!(profile::profiles(&cfg).is_err());
    }
    for (key, invalid) in [
        ("token_file", json!("")),
        ("remote_host", json!("not/a/host")),
        ("remote_ingress_host", json!("host:65536")),
        ("tls", json!("false")),
        ("upload_dir", json!("relative")),
    ] {
        let mut cfg = remote.config();
        cfg["profiles"][1][key] = invalid;
        assert!(profile::profiles(&cfg).is_err());
    }
    for (kind, id) in [("ssh", "api"), ("codex", "dev"), ("ssh", "missing")] {
        assert!(remote.spec(&json!({"kind":kind,"profile_id":id})).is_err());
    }
    for delta in [
        json!({"remote_port":0}),
        json!({"proxy_port":remote.port()}),
        json!({"shell_profile":"unknown"}),
        json!({"active_profile":"missing"}),
        json!({"terminal_scrollback":9999}),
        json!({"terminal_scrollback":200001}),
        json!({"terminal_scrollback":10000.5}),
        json!({"terminal_scrollback":"50000"}),
        json!({"terminal_buffer_mb":0}),
        json!({"terminal_buffer_mb":65}),
        json!({"terminal_buffer_mb":1.5}),
        json!({"terminal_buffer_mb":null}),
    ] {
        assert!(remote.save(&delta, false).is_err());
    }
    assert_eq!(remote.config()["active_profile"], "dev");
}

#[test]
fn remote_codex_accepts_windows_drive_paths_but_ssh_stays_posix() {
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), 8123);
    for cwd in [r"D:\Work Trees\app", "c:/projects/app"] {
        let spec = remote
            .spec(&json!({"kind":"codex","profile_id":"api","remote_cwd":cwd}))
            .unwrap();
        assert_eq!(spec["remote_cwd"], cwd);
        assert!(
            remote
                .spec(&json!({"kind":"ssh","remote_cwd":cwd}))
                .is_err()
        );
    }
    for cwd in ["D:relative", "1:/app", "app", "C:/path\nnext"] {
        assert!(
            remote
                .spec(&json!({"kind":"codex","profile_id":"api","remote_cwd":cwd}))
                .is_err()
        );
    }
}

#[test]
fn binding_session_lifetime_and_persistent_selection() {
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), 8123);
    let body = json!({"kind":"ssh","remote_cwd":"/home/dev/a 'b' $HOME"});
    let mut spec = remote.spec(&body).unwrap();
    let argv = remote.argv(&spec).unwrap();
    assert!(argv.contains(&"2202".into()));
    assert_eq!(argv[argv.len() - 2], "user@devbox");
    assert!(argv.last().unwrap().contains(field(&spec, "tmux_session")));
    assert_ne!(
        spec["tmux_session"],
        remote.spec(&body).unwrap()["tmux_session"]
    );
    assert_eq!(spec["binding"], json!(["user@devbox", 2202, true]));
    remote.register("tid", &spec).unwrap();
    let _ = remote.save(&json!({"active_profile":"api"}), true).unwrap();
    let restarted = Remote::load(root.path(), "test").unwrap();
    assert_eq!(restarted.config()["active_profile"], "api");
    assert_eq!(restarted.argv(&spec).unwrap(), argv);
    assert_eq!(
        restarted.spec(&json!({"kind":"codex"})).unwrap()["remote_cwd"],
        "/work"
    );
    let mut cfg = remote.config();
    cfg["profiles"][0]["ssh_target"] = json!("new-host");
    assert_eq!(
        remote.save(&cfg, false).unwrap_err().0,
        StatusCode::CONFLICT
    );
    remote.unregister("tid");
    let _ = remote.save(&cfg, false).unwrap();
    assert!(remote.argv(&spec).is_err());
    spec["tmux_session"] = json!("invalid");
    assert!(restarted.argv(&spec).is_err());
    assert!(
        !fs::read_to_string(root.path().join("config.json"))
            .unwrap()
            .contains("test-only")
    );
}

#[cfg(unix)]
#[test]
fn shell_helper_is_private_idempotent_and_respects_quoted_paths() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), 8123);
    let cwd = root.path().join("a 'quoted' $HOME");
    fs::create_dir(&cwd).unwrap();
    let mut cfg = remote.config();
    cfg["profiles"][0]["tmux"] = json!(false);
    cfg["profiles"][0]["integration"] = json!(true);
    let _ = remote.save(&cfg, false).unwrap();
    let spec = remote
        .spec(&json!({"kind":"ssh","remote_cwd":cwd}))
        .unwrap();
    assert_eq!(
        spec["binding"],
        json!(["user@devbox", 2202, false, "helper"])
    );
    let shell = root.path().join("fake-shell");
    fs::write(
        &shell,
        "#!/bin/sh\npwd\ncmux browser open http://localhost:7821/test\ncmux notify 'build done'\n",
    )
    .unwrap();
    fs::set_permissions(&shell, fs::Permissions::from_mode(0o700)).unwrap();
    for _ in 0..2 {
        let argv = remote.argv(&spec).unwrap();
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(argv.last().unwrap())
            .env_clear()
            .env("HOME", root.path())
            .env("SHELL", &shell)
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap();
        let stdout = String::from_utf8(out.stdout).unwrap();
        assert!(out.status.success());
        assert!(stdout.contains(cwd.to_str().unwrap()));
        assert!(stdout.contains("localhost:7821/test"));
        assert!(stdout.contains("build done"));
    }
    assert!(!root.path().join(".profile").exists());
}

#[tokio::test]
async fn disabling_history_reports_cleanup_and_allows_retry_after_partial_failure() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("state.json");
    let db = path.with_extension("history.sqlite3");
    fs::write(
        root.path().join("config.json"),
        r#"{"restore_history":true}"#,
    )
    .unwrap();
    let remote = Remote::load(root.path(), "test").unwrap();
    let book = SharedBook::default();
    let mut term = crate::terminal::Term::new("w", json!({}), remote.buffer_limit());
    term.encrypted = Some("cipher".to_owned());
    term.buffer.push(b"live");
    book.lock().await.terms.insert("t".into(), term);
    let endpoint = format!(
        "http://127.0.0.1:{}/api/config",
        serve(remote.routes(book.clone())).await
    );
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let disable = || async {
        client
            .post(&endpoint)
            .json(&json!({"restore_history": false}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    };
    fs::create_dir(&db).unwrap();
    let result = disable().await;
    assert_eq!(result["ok"], true);
    assert_eq!(result["history_cleared"], false);
    assert!(remote.state.lock().unwrap().history_clear_failed);
    {
        let book = book.lock().await;
        let term = &book.terms["t"];
        assert!(term.encrypted.is_none() && term.dirty);
        assert_eq!(term.buffer.snapshot(4).concat(), b"live");
    }
    assert_eq!(
        Remote::load(root.path(), "test").unwrap().config()["restore_history"],
        false
    );
    fs::remove_dir(&db).unwrap();
    let snapshot = json!({"workspaces":[],"terminals":{"t":{"spec":{},"history":"cipher"}}});
    crate::history::save(&path, snapshot.clone()).unwrap();
    crate::history::save(&path, snapshot).unwrap();
    assert!(db.is_file());
    assert_eq!(disable().await["history_cleared"], true);
    assert!(!remote.state.lock().unwrap().history_clear_failed);
    assert!(!db.exists());
    for file in [path.clone(), path.with_extension("backup")] {
        assert_eq!(
            crate::read_json(file).unwrap()["terminals"]["t"],
            json!({"spec":{}})
        );
    }
}

#[tokio::test]
async fn terminal_limits_default_persist_and_resize_existing_streams() {
    const MIB: usize = 1024 * 1024;
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), 8123);
    let book = SharedBook::default();
    let mut term = crate::terminal::Term::new("w", json!({}), remote.buffer_limit());
    term.buffer.push(&vec![b'x'; MIB + 123]);
    let initial = term.attach_meta(remote.scrollback());
    assert_eq!(initial["buffer_length"], MIB + 123);
    assert_eq!(initial["terminal_scrollback"], 50_000);
    book.lock().await.terms.insert("t".into(), term);
    let endpoint = format!(
        "http://127.0.0.1:{}/api/config",
        serve(remote.routes(book.clone())).await
    );
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let current = client
        .get(&endpoint)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(current["config"]["terminal_buffer_mb"], 16);
    assert_eq!(current["config"]["terminal_scrollback"], 50_000);
    let mut events = remote.subscribe();
    for (mb, lines) in [(1, 10_000), (64, 200_000)] {
        let result = client
            .post(&endpoint)
            .json(&json!({"terminal_buffer_mb":mb,"terminal_scrollback":lines}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(result["restart_required"], false);
        assert_eq!(result["config"]["terminal_buffer_mb"], mb);
        assert_eq!(
            events.try_recv().unwrap()["config"]["config"]["terminal_scrollback"],
            lines
        );
        let mut guard = book.lock().await;
        let term = guard.terms.get_mut("t").unwrap();
        if mb == 64 {
            term.buffer.push(b"more");
        }
        let meta = term.attach_meta(remote.scrollback());
        assert_eq!(meta["terminal_scrollback"], lines);
        assert_eq!(meta["output_stream"], initial["output_stream"]);
        assert_eq!(meta["buffer_start"], 123);
        assert_eq!(meta["buffer_length"], if mb == 1 { MIB } else { MIB + 4 });
    }
    let restarted = Remote::load(root.path(), "test").unwrap();
    let status = restarted.status().await;
    assert_eq!(status["terminal_buffer_mb"], 64);
    assert_eq!(status["terminal_scrollback"], 200_000);
    assert_eq!(restarted.buffer_limit(), 64 * MIB);
}

#[tokio::test]
async fn diagnostics_and_config_api() {
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), 8123);
    remote.set_recovered("recovered");
    let status = remote.status().await;
    assert!(status["remote_ok"].is_null());
    assert!(!status.to_string().contains("fixture"));
    assert!(!remote.profiles().to_string().contains("token_file"));
    let base = format!(
        "http://127.0.0.1:{}",
        serve(remote.routes(SharedBook::default())).await
    );
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let doctor = client
        .get(format!("{base}/api/doctor"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(doctor["recovered"], "recovered");
    assert!(
        doctor["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["id"] == "ssh")
    );
    assert!(doctor["wsl_distros"].is_array());
    assert!(!doctor.to_string().contains("token_file"));
    let mut events = remote.subscribe();
    let new_port = (1..=3)
        .find(|&n| n != remote.port() && n != remote.proxy_port())
        .unwrap();
    let result = client
        .post(format!("{base}/api/config"))
        .json(&json!({"port":new_port}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(result["running_port"], remote.port());
    assert_eq!(result["history_cleared"], false);
    assert_eq!(result["restart_fields"], json!(["port"]));
    assert_eq!(events.try_recv().unwrap()["type"], "config");
}

#[tokio::test]
async fn websocket_binding_and_selection_survive_switch() {
    const ID: &str = "019c7714-3b77-74d1-9866-e1f484aae2ab";
    async fn resume(mut sock: axum::extract::ws::WebSocket) {
        let request = sock.recv().await.unwrap().unwrap().into_text().unwrap();
        assert!(request.contains("thread/resume"));
        let reply = json!({"id":"req","result":{"thread":{
            "id":ID,"preview":"private text","status":{"type":"active","activeFlags":[]}
        }}});
        sock.send(Message::Text(reply.to_string().into()))
            .await
            .unwrap();
        for status in [
            json!({"type":"active","activeFlags":["waitingOnUserInput"]}),
            json!({"type":"idle"}),
        ] {
            let _ = sock.recv().await.unwrap().unwrap();
            let changed =
                json!({"method":"thread/status/changed","params":{"threadId":ID,"status":status}});
            sock.send(Message::Text(changed.to_string().into()))
                .await
                .unwrap();
        }
        sock.send(Message::Close(Some(CloseFrame {
            code: 1011,
            reason: "disconnect".into(),
        })))
        .await
        .unwrap();
    }
    let upstream = Router::new().route(
        "/",
        get(|headers: HeaderMap, ws: WebSocketUpgrade| async move {
            assert_eq!(headers[header::HOST], "app.test");
            assert_eq!(headers[header::AUTHORIZATION], "Bearer test-only");
            ws.on_upgrade(resume)
        }),
    );
    let root = tempfile::tempdir().unwrap();
    let mut remote = fixture(root.path(), serve(upstream).await);
    remote.proxy_port = TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    remote.start_proxy().await;
    let spec = remote
        .spec(&json!({"kind":"codex","profile_id":"api"}))
        .unwrap();
    let (_, old_route) = remote.register("t", &spec).unwrap();
    let (_, route) = remote.register("t", &spec).unwrap();
    assert_ne!(route, old_route);
    let req = |token: &str| {
        let mut r = format!("ws://127.0.0.1:{}/", remote.proxy_port())
            .into_client_request()
            .unwrap();
        r.headers_mut().insert(
            header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
        r
    };
    let mut forbidden = req(&route);
    forbidden
        .headers_mut()
        .insert(header::ORIGIN, "http://localhost:3000".parse().unwrap());
    for request in [req(&old_route), forbidden] {
        assert!(matches!(connect_async(request).await,Err(Error::Http(r)) if r.status()==401));
    }
    let mut events = remote.subscribe();
    let (mut socket, _) = connect_async(req(&route)).await.unwrap();
    socket
        .send(Frame::Text(
            r#"{"id":"req","method":"thread/resume"}"#.into(),
        ))
        .await
        .unwrap();
    let text = socket.next().await.unwrap().unwrap().into_text().unwrap();
    assert!(text.contains(ID));
    assert_eq!(
        events.try_recv().unwrap(),
        json!({"type":"session","tid":"t"})
    );
    assert_eq!(remote.take_activity("t"), Some(CodexActivity::Working));
    assert_eq!(remote.take_activity("t"), None);
    socket.send(Frame::Text("next".into())).await.unwrap();
    let text = socket.next().await.unwrap().unwrap().into_text().unwrap();
    assert!(text.contains("thread/status/changed"));
    assert_eq!(
        events.try_recv().unwrap(),
        json!({"type":"activity","tid":"t"})
    );
    assert_eq!(remote.take_activity("t"), Some(CodexActivity::Blocked));
    socket.send(Frame::Text("next".into())).await.unwrap();
    let text = socket.next().await.unwrap().unwrap().into_text().unwrap();
    assert!(text.contains("idle"));
    let _ = timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap();
    let session = remote.session("t").unwrap();
    assert!(!session.to_string().contains("private text"));
    assert!(session.get("activity").is_none());
    assert_eq!(session["thread_id"], ID);
    assert_eq!(session["thread_empty"], false);
    assert_eq!(session["upstream_lost"], true);
    remote.revoke("t");
    // The queued idle event from this route cannot affect a replacement PTY.
    assert_eq!(remote.take_activity("t"), None);
    assert!(matches!(connect_async(req(&route)).await,Err(Error::Http(r)) if r.status()==401));
}

#[tokio::test]
async fn upload_uses_files_host_and_profile() {
    let upstream=Router::new().route("/upload",put(|headers:HeaderMap,Query(q):Query<HashMap<String,String>>,bytes:Bytes|async move{
        assert_eq!(headers[header::HOST],"files.test");
        assert_eq!(headers[header::AUTHORIZATION],"Bearer test-only");
        assert_eq!(bytes.as_ref(),b"test");
        Json(json!({"path":q["path"]}))
    }));
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), serve(upstream).await);
    let url = format!(
        "http://127.0.0.1:{}/api/upload",
        serve(remote.routes(SharedBook::default())).await
    );
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = || {
        client
            .post(&url)
            .query(&[("name", r"C:\temp\a?:b.txt"), ("profile_id", "api")])
    };
    assert_eq!(request().send().await.unwrap().status(), 400);
    let response = request().body("test").send().await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"ok":true,"path":"/uploads/a__b.txt","size":4})
    );
}

#[tokio::test]
async fn port_forward_reuse_and_tunnel_handshake() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), listener.local_addr().unwrap().port());
    let web = format!(
        "http://127.0.0.1:{}/api/port-forward",
        serve(remote.routes(SharedBook::default())).await
    );
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let forward = async |id: &str| {
        let response = client
            .post(&web)
            .json(&json!({"profile_id":id,"port":8000}))
            .send()
            .await
            .unwrap();
        response.json::<Value>().await.unwrap()["local_port"]
            .as_u64()
            .unwrap() as u16
    };
    let port = forward("api").await;
    assert_eq!(port, forward("api").await);
    assert_ne!(port, forward("dev").await);
    assert_eq!(remote.forward_count(), 2);
    let server = tokio::spawn(async move {
        let (mut upstream, _) = listener.accept().await.unwrap();
        let mut bytes = vec![];
        while !bytes.ends_with(b"\r\n\r\n") {
            bytes.push(upstream.read_u8().await.unwrap())
        }
        let text = String::from_utf8(bytes).unwrap().to_ascii_lowercase();
        assert!(text.contains("get /tunnel?port=8000 http/1.1"));
        assert!(text.contains("host: files.test"));
        assert!(text.contains("authorization: bearer test-only"));
        upstream.write_all(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tunnel\r\n\r\n").await.unwrap();
        let mut bytes = [0; 5];
        upstream.read_exact(&mut bytes).await.unwrap();
        assert_eq!(&bytes, b"hello");
        upstream.write_all(b"world").await.unwrap();
    });
    let mut socket = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    socket.write_all(b"hello").await.unwrap();
    let mut bytes = [0; 5];
    timeout(Duration::from_secs(4), socket.read_exact(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&bytes, b"world");
    server.await.unwrap();
    let _ = remote
        .save(&json!({"profiles":[],"active_profile":"default"}), false)
        .unwrap();
    assert_eq!(remote.forward_count(), 0);
}

#[test]
fn jupyter_profile_accepts_server_roots_but_never_embedded_secrets_or_ssh_targets() {
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), 8123);
    let mut cfg = json!({"profiles":[{"id":"j","name":"Notebook","jupyter_url":"https://example.test/user/team"}],"active_profile":"j"});
    let _ = remote.save(&cfg, false).unwrap();
    let spec = remote
        .spec(&json!({"kind":"jupyter","jupyter_terminal":"abc-1"}))
        .unwrap();
    assert_eq!(spec["binding"], json!(["https://example.test/user/team/"]));
    assert_eq!(spec["jupyter_terminal"], "abc-1");
    assert!(remote.spec(&json!({"kind":"codex"})).is_err());
    assert!(
        remote
            .spec(&json!({"kind":"jupyter","jupyter_terminal":"a/b"}))
            .is_err()
    );
    cfg["profiles"][0]["ssh_target"] = json!("alias");
    assert!(remote.save(&cfg, false).is_err());
    cfg["profiles"][0]
        .as_object_mut()
        .unwrap()
        .remove("ssh_target");
    for url in [
        "file:///etc",
        "https://me:pass@host",
        "http://remote.example.org",
        "https://host/?token=xyz",
        "https://host/#secret",
        "https://host/lab",
        "https://host/user/name/tree/",
    ] {
        cfg["profiles"][0]["jupyter_url"] = json!(url);
        assert!(remote.save(&cfg, false).is_err(), "{url}");
    }
}

#[test]
fn jupyter_http_is_opt_in_per_server_and_survives_reload() {
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), 8123);
    let mut cfg = json!({"profiles":[{"id":"j","name":"Notebook","jupyter_url":"http://10.0.0.8:8888/user/demo"}],"active_profile":"j"});
    for flag in [json!(false), json!("true"), json!(1)] {
        cfg["profiles"][0]["jupyter_allow_http"] = flag;
        assert!(remote.save(&cfg, false).is_err());
    }
    cfg["profiles"][0]["jupyter_allow_http"] = json!(true);
    let _ = remote.save(&cfg, false).unwrap();
    let restored = Remote::load(root.path(), "test").unwrap();
    assert_eq!(restored.config()["profiles"][0]["jupyter_allow_http"], true);
    let spec = restored.spec(&json!({"kind":"jupyter"})).unwrap();
    restored.jupyter_server(&spec).unwrap();

    let mut second = cfg.clone();
    second["profiles"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"other","name":"Other","jupyter_url":"http://other.example.org/"}));
    assert!(restored.save(&second, false).is_err());
    for url in [
        "ftp://example.org",
        "http://u:p@host",
        "http://host/?token=no",
        "http://host/lab",
    ] {
        cfg["profiles"][0]["jupyter_url"] = json!(url);
        assert!(restored.save(&cfg, false).is_err(), "{url}");
    }
    for url in [
        "https://example.org",
        "http://localhost",
        "http://[::1]",
        "http://127.0.0.2",
    ] {
        cfg["profiles"][0]["jupyter_url"] = json!(url);
        let _ = restored.save(&cfg, false).unwrap();
        assert!(
            restored.config()["profiles"][0]
                .get("jupyter_allow_http")
                .is_none()
        );
    }
}

#[tokio::test]
async fn history_is_read_only_scoped_to_the_selected_thread_and_omits_tool_data() {
    const ID: &str = "019c7714-3b77-74d1-9866-e1f484aae2ab";
    async fn receive(sock: &mut axum::extract::ws::WebSocket) -> Value {
        let text = sock.recv().await.unwrap().unwrap().into_text().unwrap();
        serde_json::from_str(&text).unwrap()
    }
    let upstream = Router::new().route("/", get(|headers: HeaderMap, ws: WebSocketUpgrade| async move {
        assert_eq!(headers[header::HOST], "app.test");
        assert_eq!(headers[header::AUTHORIZATION], "Bearer test-only");
        ws.on_upgrade(|mut sock| async move {
            assert_eq!(receive(&mut sock).await["method"], "initialize");
            sock.send(Message::Text(json!({"id":1,"result":{}}).to_string().into())).await.unwrap();
            assert_eq!(receive(&mut sock).await["method"], "initialized");
            let request = receive(&mut sock).await;
            assert_eq!(request["method"], "thread/turns/list");
            assert_eq!(request["params"]["threadId"], ID);
            if request["params"]["cursor"].is_null() {
                sock.send(Message::Text(json!({"id":2,"error":{"code":-32601}}).to_string().into())).await.unwrap();
                let legacy = receive(&mut sock).await;
                assert_eq!(legacy["method"],"thread/read");
                assert_eq!(legacy["params"],json!({"threadId":ID,"includeTurns":true}));
                let reply = json!({"id":3,"result":{"thread":{"id":ID,"turns":[
                    {"items":[{"type":"agentMessage","text":"first"}]},
                    {"items":[{"type":"agentMessage","text":"last"}]}
                ]}}});
                sock.send(Message::Text(reply.to_string().into())).await.unwrap();
                return;
            }
            assert_eq!(request["params"]["cursor"], "before");
            assert_eq!(request["params"]["sortDirection"], "desc");
            let reply = json!({"id":2,"result":{"nextCursor":"older","data":[
                {"items":[{"type":"agentMessage","text":"第二轮"}]},
                {"items":[
                    {"type":"userMessage","content":[{"type":"text","text":"测试内容"},{"type":"image","url":"private-url"}]},
                    {"type":"commandExecution","aggregatedOutput":"secret"},
                    {"type":"reasoning","text":"hidden"},
                    {"type":"agentMessage","text":"第一轮"}
                ]}
            ]}});
            sock.send(Message::Text(reply.to_string().into())).await.unwrap();
        })
    }));
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), serve(upstream).await);
    let spec = remote
        .spec(&json!({"kind":"codex","profile_id":"api"}))
        .unwrap();
    remote.register("t", &spec).unwrap();
    let request = json!({"thread_id":ID, "cursor":"before"});
    assert!(remote.codex_history("t", &request).await.is_err());
    remote
        .state
        .lock()
        .unwrap()
        .sessions
        .get_mut("t")
        .unwrap()
        .changes["thread_id"] = json!(ID);
    assert!(
        remote
            .codex_history("t", &json!({"thread_id":Uuid::new_v4().to_string()}))
            .await
            .is_err()
    );
    assert_eq!(
        remote.codex_history("t", &request).await.unwrap(),
        json!({
            "messages":[{"role":"user","text":"测试内容"},{"role":"assistant","text":"第一轮"},
                        {"role":"assistant","text":"第二轮"}],
            "cursor":"older"
        })
    );
    assert!(
        !remote
            .session("t")
            .unwrap()
            .to_string()
            .contains("测试内容")
    );
    let legacy = remote
        .codex_history("t", &json!({"thread_id":ID}))
        .await
        .unwrap();
    assert_eq!(legacy["messages"][0]["text"], "first");
    assert_eq!(legacy["messages"][1]["text"], "last");
    assert!(legacy["cursor"].is_null());
    remote.revoke("t");
    assert!(remote.codex_history("t", &request).await.is_err());
}

#[tokio::test]
async fn codex_preview_requires_confirmation_for_the_exact_target_and_closes_its_stream() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let root = tempfile::tempdir().unwrap();
    let remote = fixture(root.path(), listener.local_addr().unwrap().port());
    let mut cfg = remote.config();
    cfg["profiles"][1]["files_host"] = json!("");
    let _ = remote.save(&cfg, false).unwrap();
    let base = format!(
        "http://127.0.0.1:{}",
        serve(remote.routes(SharedBook::default())).await
    );
    let endpoint = format!("{base}/api/port-forward");
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |body: Value| {
        http.post(&endpoint)
            .header(header::ORIGIN, &base)
            .json(&body)
    };
    let mut body = json!({"profile_id":"api","port":8000});
    assert_eq!(
        http.post(&endpoint)
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    let first: Value = request(body.clone())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(first["confirm_codex"][0], "api");
    assert_eq!(first["confirm_codex"][2], 8000);
    assert!(!first.to_string().contains("test-only"));
    assert_eq!(remote.forward_count(), 0);
    body["codex"] = json!({"confirm":first["confirm_codex"]});
    body["port"] = json!(8001);
    assert_eq!(
        request(body.clone()).send().await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    assert!(
        timeout(Duration::from_millis(50), listener.accept())
            .await
            .is_err()
    );

    let upstream = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        async fn receive(ws: &mut tokio_tungstenite::WebSocketStream<TcpStream>) -> Value {
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap()
        }
        assert_eq!(receive(&mut ws).await["method"], "initialize");
        ws.send(Frame::text(r#"{"id":1,"result":{}}"#))
            .await
            .unwrap();
        assert_eq!(receive(&mut ws).await["method"], "initialized");
        let exec = receive(&mut ws).await;
        assert_eq!(exec["method"], "command/exec");
        let params = &exec["params"];
        assert!(params.get("sandboxPolicy").is_none());
        assert_eq!(params["command"][0], "node");
        assert_eq!(params["command"][1], "-e");
        assert_eq!(params["command"][3], "8000");
        assert_eq!(params["command"].as_array().unwrap().len(), 4);
        assert_eq!(params["tty"], false);
        assert!(!exec.to_string().contains("test-only"));
        let delta = |pid: &Value, stream: &str, data: &[u8]| {
            Frame::text(json!({
            "method":"command/exec/outputDelta","params":{
                "processId":pid,"stream":stream,"deltaBase64":STANDARD.encode(data),"capReached":false
            }
        }).to_string())
        };
        let pid = &params["processId"];
        ws.send(delta(&json!("other"), "stdout", b"ignore"))
            .await
            .unwrap();
        ws.send(delta(pid, "stderr", b"CMUX_RE")).await.unwrap();
        ws.send(delta(pid, "stderr", b"ADY\r\n")).await.unwrap();
        let input = receive(&mut ws).await;
        assert_eq!(input["method"], "command/exec/write");
        assert_eq!(input["params"]["processId"], *pid);
        let data = STANDARD
            .decode(field(&input["params"], "deltaBase64"))
            .unwrap();
        assert_eq!(data, b"\xff\0hi");
        ws.send(Frame::text(
            json!({"id":input["id"],"result":{}}).to_string(),
        ))
        .await
        .unwrap();
        ws.send(delta(pid, "stdout", &data)).await.unwrap();
        assert!(!matches!(ws.next().await, Some(Ok(Frame::Text(_)))));
    });

    body["port"] = json!(8000);
    let ready: Value = request(body.clone())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let port = ready["local_port"].as_u64().unwrap() as u16;
    assert_eq!(remote.forward_count(), 1);
    let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    tcp.write_all(b"\xff\0hi").await.unwrap();
    let mut output = [0; 4];
    timeout(Duration::from_secs(3), tcp.read_exact(&mut output))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(output, *b"\xff\0hi");
    body["codex"] = json!({"lease":ready["lease"]});
    let reused: Value = request(body.clone())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reused, ready);
    http.post(format!("{endpoint}/close"))
        .json(&body["codex"])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    timeout(Duration::from_secs(3), upstream)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(remote.forward_count(), 0);
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    let expired: Value = request(body).send().await.unwrap().json().await.unwrap();
    assert_eq!(expired, first);
}
