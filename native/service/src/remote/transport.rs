//! File uploads and preview tunnels. A listener belongs to one immutable
//! server configuration; dropping it cancels all its active tunnels.
use super::*;
use axum::{body::Bytes, extract::Query};
use reqwest::{Client, header, redirect::Policy};
use std::{process::Stdio, sync::OnceLock};
use tokio::{
    io::{self, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinSet,
};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, pki_types::ServerName},
};

pub(super) fn tls_config() -> &'static ClientConfig {
    static TLS: OnceLock<ClientConfig> = OnceLock::new();
    TLS.get_or_init(|| {
        let mut roots = RootCertStore::empty();
        roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
        // Match the TLS provider used by reqwest and tokio-tungstenite.
        #[allow(deprecated)]
        ClientConfig::builder_with_provider(Arc::new(
            tokio_rustls::rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("TLS protocol versions")
        .with_root_certificates(roots)
        .with_no_client_auth()
    })
}

pub(super) async fn probe(p: &Profile) -> Result<()> {
    let stream = TcpStream::connect((p.remote_host.as_str(), p.remote_port)).await?;
    if p.tls {
        let tls = TlsConnector::from(Arc::new(tls_config().clone()));
        let _ = tls
            .connect(ServerName::try_from(p.remote_host.clone())?, stream)
            .await?;
    }
    Ok(())
}

fn files_request(
    p: &Profile,
    method: reqwest::Method,
    endpoint: &str,
) -> Result<reqwest::RequestBuilder> {
    ensure!(!p.files_host.is_empty(), "该服务器未配置文件服务");
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .http1_only()
        .connect_timeout(Duration::from_secs(15));
    if p.tls {
        builder = builder.use_preconfigured_tls(tls_config().clone());
    }
    let scheme = if p.tls { "https" } else { "http" };
    let url = format!("{scheme}://{}/{endpoint}", p.authority());
    Ok(builder
        .build()?
        .request(method, url)
        .header(header::HOST, &p.files_host)
        .bearer_auth(p.token()?))
}

fn safe_filename(name: &str) -> String {
    let leaf = name.rsplit(['\\', '/']).next().unwrap_or("").trim();
    if matches!(leaf, "" | "." | "..") {
        return "file.bin".into();
    }
    leaf.chars()
        .take(180)
        .map(|c| {
            if c.is_control() || r#":*?"<>|"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect()
}

pub(super) async fn upload(
    State(remote): State<Remote>,
    Query(query): Query<HashMap<String, String>>,
    bytes: Bytes,
) -> Reply {
    if bytes.is_empty() {
        return Err(bad("文件为空"));
    }
    let p = remote
        .state
        .lock()
        .unwrap()
        .profile(&json!(query.get("profile_id")))
        .map_err(bad)?
        .clone();
    let safe = safe_filename(query.get("name").map_or("", String::as_str));
    let path = format!("{}/{safe}", p.upload_dir.trim_end_matches('/'));
    let size = bytes.len();
    let response = files_request(&p, reqwest::Method::PUT, "upload")
        .map_err(gateway)?
        .query(&[("path", path)])
        .timeout(Duration::from_secs(180))
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(bytes)
        .send()
        .await
        .map_err(|_| gateway("上传请求失败"))?;
    let status = response.status();
    let result = response.json::<Value>().await.unwrap_or_default();
    if status != StatusCode::OK {
        return Err(gateway(
            result["error"]
                .as_str()
                .map_or_else(|| format!("HTTP {status}"), String::from),
        ));
    }
    let path = result["path"]
        .as_str()
        .ok_or_else(|| gateway("文件服务没有返回上传路径"))?;
    Ok(Json(
        json!({"ok":true,"path":path,"size":result["size"].as_u64().unwrap_or(size as u64)}),
    ))
}

async fn tunnel(local: &mut TcpStream, p: &Profile, port: u16) -> Result<()> {
    if !p.files_host.is_empty() {
        let req = files_request(p, reqwest::Method::GET, "tunnel")?
            .query(&[("port", port)])
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "tunnel");
        let response = timeout(Duration::from_secs(25), req.send()).await??;
        ensure!(
            response.status() == StatusCode::SWITCHING_PROTOCOLS,
            "预览握手失败"
        );
        let mut upstream = response.upgrade().await?;
        let _ = io::copy_bidirectional(local, &mut upstream).await;
    } else {
        let args = p.ssh_base()?;
        let mut child = shell::hidden(&args[0])
            .args(&args[1..])
            .args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-W",
                &format!("127.0.0.1:{port}"),
                &p.ssh_target,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut upstream = io::join(child.stdout.take().unwrap(), child.stdin.take().unwrap());
        let _ = io::copy_bidirectional(local, &mut upstream).await;
        let _ = child.kill().await;
    }
    Ok(())
}

async fn listen(listener: TcpListener, p: Profile, port: u16) {
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = clients.join_next(), if !clients.is_empty()=>{},
            conn = listener.accept()=>{
                let Ok((mut socket,_))=conn else {break};
                let profile=p.clone();
                clients.spawn(async move{
                    if tunnel(&mut socket,&profile,port).await.is_err(){
                        let _=socket.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n").await;
                    }
                });
            }
        }
    }
}

impl Remote {
    async fn forward(&self, p: Profile, port: u16) -> Result<u16, ApiError> {
        let key = (p.id.clone(), port, None);
        if let Some(entry) = self.state.lock().unwrap().forwards.get(&key)
            && !entry.task.is_finished()
        {
            return Ok(entry.port);
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(gateway)?;
        let local_port = listener.local_addr().map_err(gateway)?.port();
        let mut state = self.state.lock().unwrap();
        if !state.profiles.contains(&p) {
            return Err(bad("服务器已变更，请重试"));
        }
        if let Some(entry) = state.forwards.get(&key)
            && !entry.task.is_finished()
        {
            return Ok(entry.port);
        }
        let task = tokio::spawn(listen(listener, p, port));
        state.forwards.insert(
            key,
            Forward {
                port: local_port,
                task,
            },
        );
        Ok(local_port)
    }
}

pub(super) async fn port_forward(
    State(remote): State<Remote>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> Reply {
    let port = port(&body["port"]).map_err(bad)?;
    let p = remote
        .state
        .lock()
        .unwrap()
        .profile(&body["profile_id"])
        .map_err(bad)?
        .clone();
    if p.files_host.is_empty() && p.ssh_target.is_empty() {
        // api::local validates the origin when present. CLI calls cannot
        // interactively authorize starting a process on the Codex server.
        if !headers.contains_key("origin") || p.remote_host.is_empty() || body["profile_id"] != p.id
        {
            return Err(bad(
                "请在内置浏览器中确认 Codex 预览，或配置 SSH 或文件服务",
            ));
        }
        return codex_preview::open(&remote, p, port, &body).await;
    }
    if body.get("codex").is_some() {
        return Err(bad("服务器已变更，请重新打开预览"));
    }
    let local = remote.forward(p, port).await?;
    Ok(Json(
        json!({"port":port,"local_port":local,"url":format!("http://127.0.0.1:{local}/")}),
    ))
}
