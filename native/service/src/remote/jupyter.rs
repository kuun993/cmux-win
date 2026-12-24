//! Jupyter Server REST and terminal socket transport. Only profile settings
//! live in config. Session credentials never enter a terminal spec.
use super::*;
use axum::http::{HeaderValue, header};
use reqwest::{Client, Method, redirect::Policy};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Error as WsError, client::IntoClientRequest, protocol::WebSocketConfig},
};
use url::{Host, Url};
pub(crate) type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
pub(super) type Tokens = HashMap<String, HeaderValue>;
const TIMEOUT: Duration = Duration::from_secs(12);

pub(super) fn needs_http_consent(url: &Url) -> bool {
    url.scheme() == "http"
        && !match url.host() {
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            Some(Host::Domain("localhost")) => true,
            _ => false,
        }
}

pub(super) fn base_url(raw: &str, allow_http: bool) -> Result<Url> {
    ensure!(
        raw.len() <= 2048 && !raw.contains(['\\', '?', '#']) && !raw.chars().any(char::is_control),
        "请填写 Jupyter 服务根地址，令牌请单独填写"
    );
    let mut url = Url::parse(raw.trim()).map_err(|_| anyhow!("Jupyter 地址格式无效"))?;
    ensure!(
        url.username().is_empty() && url.password().is_none() && url.host().is_some(),
        "请输入不含账号密码的 Jupyter 地址"
    );
    ensure!(
        matches!(url.scheme(), "http" | "https"),
        "Jupyter 仅支持 HTTP 或 HTTPS"
    );
    ensure!(
        allow_http || !needs_http_consent(&url),
        "请使用 HTTPS，或为该 Jupyter 服务器勾选「允许不安全的 HTTP 连接」"
    );
    ensure!(
        !url.path()
            .split('/')
            .any(|p| matches!(p, "lab" | "tree" | "notebooks")),
        "请填写 Jupyter 服务根地址，不要包含 /lab 或 /tree 页面路径"
    );
    if !url.path().ends_with('/') {
        url.path_segments_mut().unwrap().push("");
    }
    Ok(url)
}

pub(crate) fn terminal_name(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| {
            (1..=255).contains(&s.len())
                && !matches!(*s, "." | "..")
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~'))
        })
        .context("Jupyter 终端名称无效")
}

fn authorization(value: &Value) -> Result<Option<HeaderValue>> {
    let token = value.as_str().context("Jupyter Token 格式错误")?.trim();
    if token.is_empty() {
        return Ok(None);
    }
    ensure!(
        token.len() <= 8192 && token.bytes().all(|b| b.is_ascii_graphic()),
        "Jupyter Token 格式错误"
    );
    let mut header = HeaderValue::from_str(&format!("token {token}"))?;
    header.set_sensitive(true);
    Ok(Some(header))
}

impl StateData {
    pub(super) fn mark_jupyter_auth(&self, profiles: &mut Value) {
        if let Some(entries) = profiles.as_array_mut() {
            for item in entries
                .iter_mut()
                .filter(|v| !field(v, "jupyter_url").is_empty())
            {
                item["jupyter_authenticated"] =
                    json!(self.jupyter_tokens.contains_key(field(item, "id")));
            }
        }
    }

    pub(super) fn updated_tokens(
        &self,
        profiles: &[Profile],
        auth: Option<&Value>,
    ) -> Result<Tokens> {
        let mut tokens = self.jupyter_tokens.clone();
        tokens.retain(|id, _| {
            self.profiles
                .iter()
                .find(|p| &p.id == id)
                .is_some_and(|old| {
                    profiles
                        .iter()
                        .any(|p| &p.id == id && old.jupyter_url == p.jupyter_url)
                })
        });
        if let Some(auth) = auth {
            let id = field(auth, "profile_id");
            ensure!(
                profiles
                    .iter()
                    .any(|p| p.id == id && !p.jupyter_url.is_empty()),
                "请选择 Jupyter 服务器"
            );
            if let Some(value) = authorization(&auth["token"])? {
                tokens.insert(id.to_owned(), value);
            } else {
                tokens.remove(id);
            }
        }
        Ok(tokens)
    }
}

pub(crate) struct Server {
    base: Url,
    auth: Option<HeaderValue>,
}

impl Profile {
    pub(super) fn jupyter_base_url(&self) -> Result<Url> {
        base_url(&self.jupyter_url, self.jupyter_allow_http)
    }
}

impl Remote {
    pub(crate) fn jupyter_server(&self, spec: &Value) -> Result<Server> {
        let state = self.state.lock().unwrap();
        let profile = state.bound(spec)?;
        Ok(Server {
            base: profile.jupyter_base_url()?,
            auth: state.jupyter_tokens.get(&profile.id).cloned(),
        })
    }
}

pub(super) async fn list(State(remote): State<Remote>, Json(data): Json<Value>) -> Reply {
    let server = (|| -> Result<Server> {
        let state = remote.state.lock().unwrap();
        let saved = data
            .get("profile_id")
            .map(|v| state.profile(v))
            .transpose()?;
        let base = match data.get("jupyter_url") {
            Some(v) => base_url(
                v.as_str().unwrap_or_default(),
                data["jupyter_allow_http"] == true,
            )?,
            None => saved.context("请选择 Jupyter 服务器")?.jupyter_base_url()?,
        };
        let auth = match data.get("token") {
            Some(token) => authorization(token)?,
            None => saved
                .filter(|p| p.jupyter_url == base.as_str())
                .and_then(|p| state.jupyter_tokens.get(&p.id).cloned()),
        };
        Ok(Server { base, auth })
    })()
    .map_err(bad)?;
    let result = server
        .rest(Method::GET, "api/terminals")
        .await
        .map_err(gateway)?;
    let items = result
        .as_array()
        .ok_or_else(|| gateway("Jupyter 返回的终端列表无效"))?;
    let terminals: Vec<_> = items
        .iter()
        .filter_map(|v| terminal_name(&v["name"]).ok())
        .map(|name| json!({"name":name}))
        .collect();
    Ok(Json(json!({"terminals":terminals})))
}

// Only a known session may be retried. An ambiguous POST can already have
// created a terminal, so a retry must never issue another POST.
#[derive(Debug)]
pub(crate) struct Transient(pub &'static str);
impl std::fmt::Display for Transient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for Transient {}

fn status_error(status: StatusCode) -> anyhow::Error {
    match status.as_u16() {
        401 | 403 => anyhow!("Jupyter 认证或终端权限不足 ({status})，请检查 Token"),
        404 => anyhow!("Jupyter 终端不存在或未启用 (404)，请检查服务根地址和终端列表"),
        300..=399 => anyhow!("Jupyter 返回重定向，请使用已启动的用户服务根地址和有效 Token"),
        500..=599 => Transient("Jupyter 服务暂不可用").into(),
        _ => anyhow!("Jupyter 请求失败 ({status})"),
    }
}

impl Server {
    async fn rest(&self, method: Method, path: &str) -> Result<Value> {
        let mut client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(TIMEOUT);
        if self.base.scheme() == "https" {
            client = client.use_preconfigured_tls(transport::tls_config().clone());
        }
        let mut request = client
            .build()?
            .request(method.clone(), self.base.join(path)?);
        if let Some(auth) = &self.auth {
            request = request.header(header::AUTHORIZATION, auth.clone());
        }
        if method == Method::POST {
            request = request.json(&json!({}));
        }
        let mut response = request
            .send()
            .await
            .map_err(|_| Transient("无法连接 Jupyter，请检查地址、网络和证书"))?;
        if !response.status().is_success() {
            return Err(status_error(response.status()));
        }
        let mut data = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| Transient("Jupyter 响应中断"))?
        {
            ensure!(data.len() + chunk.len() <= 1024 * 1024, "Jupyter 响应过大");
            data.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&data)
            .map_err(|_| anyhow!("Jupyter 响应无效，请检查是否需要登录或填写用户服务根地址"))
    }

    pub(crate) async fn create(&self) -> Result<String> {
        let terminal = self.rest(Method::POST, "api/terminals").await?;
        Ok(terminal_name(&terminal["name"])?.to_owned())
    }

    pub(crate) async fn connect(&self, name: &str) -> Result<Socket> {
        // Names are validated as single path segments before use.
        let mut url = self.base.join(&format!("terminals/websocket/{name}"))?;
        url.set_scheme(if self.base.scheme() == "https" {
            "wss"
        } else {
            "ws"
        })
        .unwrap();
        let mut request = url.as_str().into_client_request()?;
        if let Some(auth) = &self.auth {
            request
                .headers_mut()
                .insert(header::AUTHORIZATION, auth.clone());
        }
        let config = WebSocketConfig::default().max_message_size(Some(8 * 1024 * 1024));
        match timeout(
            TIMEOUT,
            connect_async_with_config(request, Some(config), true),
        )
        .await
        {
            Ok(Ok((socket, _))) => Ok(socket),
            Ok(Err(WsError::Http(r))) => Err(status_error(r.status())),
            _ => Err(Transient("无法连接 Jupyter 终端，请检查 WebSocket 和证书").into()),
        }
    }
}
