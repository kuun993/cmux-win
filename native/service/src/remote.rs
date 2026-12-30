//! Remote configuration, launch bindings and loopback-only transport endpoints.
mod codex_history;
mod codex_preview;
pub(crate) mod jupyter;
mod profile;
mod proxy;
mod shell;
#[cfg(test)]
mod tests;
mod transport;

use crate::api::SharedBook;
use anyhow::{Context, Result, anyhow, bail, ensure};
use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    routing::{get, post},
};
use profile::Profile;
pub(crate) use proxy::valid_thread;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::broadcast, time::timeout};
use uuid::Uuid;

type ApiError = (StatusCode, Json<Value>);
type Reply = Result<Json<Value>, ApiError>;

fn bad(e: impl ToString) -> ApiError {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"error":e.to_string()})),
    )
}
fn gateway(e: impl ToString) -> ApiError {
    (
        StatusCode::BAD_GATEWAY,
        Json(json!({"error":e.to_string()})),
    )
}
fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn expand(path: &str) -> PathBuf {
    if let Ok(relative) = Path::new(path).strip_prefix("~")
        && let Some(home) = env::home_dir()
    {
        return home.join(relative);
    }
    PathBuf::from(path)
}

fn defaults() -> Value {
    json!({"port":18791,"proxy_port":18790,"remote_host":"127.0.0.1","remote_port":8123,
        "remote_ingress_host":"codex.example.com","token_file":"~/.cmux-win/ws-token",
        "default_remote_cwd":"/workspace","shell":"powershell.exe","shell_profile":"powershell",
        "terminal_buffer_mb":16,"terminal_scrollback":50000,
        "files_host":"files.example.com","upload_dir":"/tmp/cmux-uploads","restore_sessions":true,
        "restore_history":false,"tls":false,"active_profile":"default","profiles":[]})
}

fn update(cfg: &mut Value, delta: &Value) -> Result<()> {
    let values = delta.as_object().context("请提供配置对象")?;
    for (key, old) in cfg.as_object_mut().unwrap() {
        if let Some(v) = values.get(key) {
            *old = v.clone();
        }
    }
    if let Some(items) = cfg["profiles"].as_array_mut() {
        for item in items.iter_mut().filter_map(Value::as_object_mut) {
            item.remove("jupyter_authenticated");
            let allow_http = item.remove("jupyter_allow_http") == Some(Value::Bool(true));
            if let Some(Value::String(raw)) = item.get_mut("jupyter_url") {
                let url = jupyter::base_url(raw, allow_http)?;
                let remember = jupyter::needs_http_consent(&url);
                *raw = url.into();
                if remember {
                    item.insert("jupyter_allow_http".into(), Value::Bool(true));
                }
            }
        }
    }
    for k in ["port", "proxy_port", "remote_port"] {
        let p = port(&cfg[k]).with_context(|| format!("{k} 必须在 1-65535"))?;
        cfg[k] = json!(p);
    }
    for (key, min, max) in [
        ("terminal_buffer_mb", 1, 64),
        ("terminal_scrollback", 10_000, 200_000),
    ] {
        ensure!(
            cfg[key].as_u64().is_some_and(|n| (min..=max).contains(&n)),
            "{key} 必须是 {min} 到 {max} 之间的整数"
        );
    }
    ensure!(
        cfg["port"] != cfg["proxy_port"],
        "本地服务端口与 WS 代理端口不能相同"
    );
    for k in [
        "remote_host",
        "remote_ingress_host",
        "token_file",
        "default_remote_cwd",
        "shell",
        "shell_profile",
        "files_host",
        "upload_dir",
    ] {
        let s = field(cfg, k);
        ensure!(
            !s.trim().is_empty() && !s.chars().any(char::is_control),
            "{k} 不能为空，且必须为单行文本"
        );
        cfg[k] = json!(s.trim());
    }
    ensure!(
        shell::valid(field(cfg, "shell_profile")),
        "shell_profile 必须是 powershell / cmd / gitbash / wsl"
    );
    ensure!(
        cfg["restore_history"].is_boolean() && cfg["restore_sessions"].is_boolean(),
        "终端恢复设置无效"
    );
    Ok(())
}

fn port(v: &Value) -> Result<u16> {
    let p = if let Some(s) = v.as_str() {
        s.trim().parse::<u16>().ok()
    } else {
        v.as_u64().and_then(|i| u16::try_from(i).ok())
    };
    p.filter(|&p| p > 0).context("端口范围 1-65535")
}

struct Forward {
    port: u16,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Forward {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Session {
    team_cwd: Option<String>,
    profile_id: String,
    binding: Value,
    route: String,
    retry: bool,
    changes: Value,
    // Consumed once by the live terminal. Never part of the persisted spec.
    activity: Option<CodexActivity>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodexActivity {
    Idle,
    Working,
    Blocked,
    Done,
    Error,
}

struct StateData {
    cfg: Value,
    profiles: Vec<Profile>,
    jupyter_tokens: jupyter::Tokens,
    sessions: HashMap<String, Session>,
    // File/SSH listeners are shared. Each interactive Codex preview owns its listener.
    forwards: HashMap<(String, u16, Option<Uuid>), Forward>,
    proxy_error: Option<String>,
    recovered: String,
    history_clear_failed: bool,
}
impl StateData {
    fn profile(&self, id: &Value) -> Result<&Profile> {
        let id = if id.is_null() {
            &self.cfg["active_profile"]
        } else {
            id
        };
        self.profiles
            .iter()
            .find(|p| id.as_str() == Some(p.id.as_str()))
            .context("服务器不存在，请检查配置")
    }
    fn bound(&self, spec: &Value) -> Result<&Profile> {
        let p = self.profile(spec.get("profile_id").unwrap_or(&json!("default")))?;
        let binding = p.binding(field(spec, "kind"))?;
        ensure!(
            spec.get("binding").is_none_or(|b| b == &binding),
            "原服务器地址或连接方式已变更，已停止恢复"
        );
        Ok(p)
    }
}

#[derive(Clone)]
pub struct Remote {
    file: PathBuf,
    version: String,
    port: u16,
    proxy_port: u16,
    state: Arc<Mutex<StateData>>,
    events: broadcast::Sender<Value>,
}

impl Remote {
    pub fn load(data: &Path, version: &str) -> Result<Self> {
        let file = data.join("config.json");
        let mut cfg = defaults();
        let mut saved = match fs::read_to_string(&file) {
            Ok(text) => serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}'))
                .context("config.json 解析失败")?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(e) => return Err(e.into()),
        };
        ensure!(saved.is_object(), "config.json 必须为对象");
        for k in [
            "port",
            "proxy_port",
            "remote_host",
            "remote_port",
            "remote_ingress_host",
            "token_file",
            "default_remote_cwd",
        ] {
            if let Ok(s) = env::var(format!("CMUX_WIN_{}", k.to_ascii_uppercase()))
                && !s.is_empty()
            {
                if k.ends_with("port") && s.parse::<u16>().is_err() {
                    continue;
                }
                saved[k] = json!(s);
            }
        }
        update(&mut cfg, &saved)?;
        let profiles = profile::profiles(&cfg)?;
        Ok(Self {
            file,
            version: version.into(),
            port: port(&cfg["port"])?,
            proxy_port: port(&cfg["proxy_port"])?,
            state: Arc::new(Mutex::new(StateData {
                cfg,
                profiles,
                jupyter_tokens: HashMap::new(),
                sessions: HashMap::new(),
                forwards: HashMap::new(),
                proxy_error: None,
                recovered: String::new(),
                history_clear_failed: false,
            })),
            events: broadcast::channel(128).0,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }
    pub fn proxy_port(&self) -> u16 {
        self.proxy_port
    }
    pub fn config(&self) -> Value {
        self.state.lock().unwrap().cfg.clone()
    }
    pub fn buffer_limit(&self) -> usize {
        let state = self.state.lock().unwrap();
        state.cfg["terminal_buffer_mb"].as_u64().unwrap() as usize * 1024 * 1024
    }
    pub fn scrollback(&self) -> u64 {
        self.state.lock().unwrap().cfg["terminal_scrollback"]
            .as_u64()
            .unwrap()
    }
    pub fn profiles(&self) -> Value {
        json!(self.state.lock().unwrap().profiles)
    }
    pub fn forward_count(&self) -> usize {
        let mut state = self.state.lock().unwrap();
        state.forwards.retain(|_, entry| !entry.task.is_finished());
        state.forwards.len()
    }
    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.events.subscribe()
    }
    pub fn set_recovered(&self, note: &str) {
        self.state.lock().unwrap().recovered = note.into();
    }

    // A new route invalidates every pending callback from an older process,
    // even when restoring the same terminal ID.
    pub fn register(&self, tid: &str, spec: &Value) -> Result<(String, String)> {
        let mut state = self.state.lock().unwrap();
        let profile = state.bound(spec)?;
        let kind = field(spec, "kind");
        let binding = profile.binding(kind)?;
        let (key, route) = if kind == "codex" {
            (
                proxy::ROUTE_ENV.to_string(),
                Uuid::new_v4().simple().to_string(),
            )
        } else {
            (String::new(), String::new())
        };
        let session = Session {
            team_cwd: tid
                .starts_with("team:")
                .then(|| field(spec, "remote_cwd").to_owned()),
            profile_id: profile.id.clone(),
            binding,
            route: route.clone(),
            retry: spec["_retry"] == true,
            changes: json!({}),
            activity: None,
        };
        state.sessions.insert(tid.into(), session);
        Ok((key, route))
    }
    pub fn revoke(&self, tid: &str) {
        if let Some(session) = self.state.lock().unwrap().sessions.get_mut(tid) {
            session.route.clear();
            session.activity = None;
        }
    }
    pub fn take_activity(&self, tid: &str) -> Option<CodexActivity> {
        self.state
            .lock()
            .unwrap()
            .sessions
            .get_mut(tid)?
            .activity
            .take()
    }
    pub fn unregister(&self, tid: &str) {
        self.state.lock().unwrap().sessions.remove(tid);
    }
    pub fn session(&self, tid: &str) -> Option<Value> {
        let state = self.state.lock().unwrap();
        let s = state.sessions.get(tid)?;
        let mut delta = s.changes.clone();
        delta["binding"] = s.binding.clone();
        delta["profile_id"] = json!(s.profile_id);
        Some(delta)
    }

    fn payload(&self, cfg: &Value) -> Value {
        let restart_fields: Vec<_> = [("port", self.port), ("proxy_port", self.proxy_port)]
            .into_iter()
            .filter_map(|(k, p)| (cfg[k] != p).then_some(k))
            .collect();
        let mut public = cfg.clone();
        self.state
            .lock()
            .unwrap()
            .mark_jupyter_auth(&mut public["profiles"]);
        json!({"config":public,"config_file":self.file,"running_port":self.port,"running_proxy_port":self.proxy_port,
            "restart_required":!restart_fields.is_empty(),"restart_fields":restart_fields,
            "token_exists":expand(field(cfg,"token_file")).is_file(),"shell_profiles":shell::shells()})
    }

    fn save(&self, delta: &Value, select: bool) -> Reply {
        let mut state = self.state.lock().unwrap();
        let mut cfg = state.cfg.clone();
        update(&mut cfg, delta).map_err(bad)?;
        if cfg["restore_history"] == true && !cfg!(windows) && !select {
            return Err(bad("加密历史仅在 Windows 可用"));
        }
        let list = profile::profiles(&cfg).map_err(bad)?;
        let tokens = state
            .updated_tokens(&list, delta.get("jupyter_auth"))
            .map_err(bad)?;
        for s in state.sessions.values() {
            let old = state
                .profiles
                .iter()
                .find(|p| p.id == s.profile_id)
                .unwrap();
            if !list
                .iter()
                .any(|p| p.id == s.profile_id && p.same_connection(old))
            {
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({"error":"请先关闭使用该服务器的标签，再修改连接或删除"})),
                ));
            }
        }
        let write = || -> Result<()> {
            let mut tmp = tempfile::NamedTempFile::new_in(self.file.parent().unwrap())?;
            serde_json::to_writer_pretty(&mut tmp, &cfg)?;
            writeln!(tmp)?;
            tmp.persist(&self.file)?;
            Ok(())
        };
        write().map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"配置文件写入失败"})),
            )
        })?;
        let old = std::mem::take(&mut state.profiles);
        state.forwards.retain(|(id, _, _), _| {
            old.iter()
                .find(|p| &p.id == id)
                .is_some_and(|p| list.contains(p))
        });
        state.profiles = list;
        state.jupyter_tokens = tokens;
        state.cfg = cfg.clone();
        drop(state);
        let mut result = self.payload(&cfg);
        let _ = self.events.send(json!({"type":"config","config":result}));
        if select {
            return Ok(Json(json!({"active_profile":cfg["active_profile"]})));
        }
        result["ok"] = json!(true);
        Ok(Json(result))
    }

    fn local_only(cfg: &Value) -> bool {
        matches!(field(cfg, "remote_host"), "127.0.0.1" | "your.remote.host")
            && cfg["remote_ingress_host"] == "codex.example.com"
            && !expand(field(cfg, "token_file")).is_file()
    }

    // Do not expose the example endpoint as a team destination or probe the
    // active host on each membership check.
    pub fn team_profiles(&self) -> Value {
        let state = self.state.lock().unwrap();
        let local = Self::local_only(&state.cfg);
        let routes = state
            .profiles
            .iter()
            .filter(|p| !p.remote_host.is_empty() && !(local && p.id == "default"))
            .map(|p| {
                json!({"id":p.id,"name":p.name,"default_remote_cwd":p.default_remote_cwd,
                "remote_host":p.remote_host,"remote_port":p.remote_port,
                "remote_ingress_host":p.remote_ingress_host,"tls":p.tls})
            })
            .collect();
        Value::Array(routes)
    }

    pub async fn status(&self) -> Value {
        let (mut list, cfg, active) = {
            let state = self.state.lock().unwrap();
            let mut profiles = json!(state.profiles);
            state.mark_jupyter_auth(&mut profiles);
            (
                profiles,
                state.cfg.clone(),
                state.profile(&Value::Null).unwrap().clone(),
            )
        };
        let local = Self::local_only(&cfg);
        if local {
            list[0]["name"] = json!("本机");
            for key in ["remote_host", "files_host", "default_remote_cwd"] {
                list[0][key] = json!("");
            }
        }
        let remote_ok = if active.remote_host.is_empty() || (active.id == "default" && local) {
            Value::Null
        } else {
            json!(matches!(
                timeout(Duration::from_secs(2), transport::probe(&active)).await,
                Ok(Ok(()))
            ))
        };
        let remote = if active.remote_host.is_empty() {
            active.ssh_target.clone()
        } else {
            active.authority()
        };
        json!({"ready":true,"version":self.version,"pty_backend":"rust","remote_ok":remote_ok,
            "profiles":list,"active_profile":active.id,"remote":remote,"remote_host":active.remote_host,
            "default_remote_cwd":active.default_remote_cwd,"proxy_port":self.proxy_port,"port":self.port,
            "codex_argv":shell::codex_argv().unwrap_or_default(),"config_file":self.file,
            "token_file":active.token_file,"files_host":active.files_host,"upload_dir":active.upload_dir,
            "terminal_buffer_mb":cfg["terminal_buffer_mb"],"terminal_scrollback":cfg["terminal_scrollback"],
            "shell_profile":cfg["shell_profile"],"shell_profiles":shell::shells()})
    }

    pub fn routes(&self, book: SharedBook) -> Router {
        Router::new()
            .route(
                "/api/config",
                get(config_get).post(config_post).layer(Extension(book)),
            )
            .route("/api/profiles/select", post(select_profile))
            .route(
                "/api/jupyter/terminals",
                post(jupyter::list).layer(DefaultBodyLimit::max(32 * 1024)),
            )
            .route("/api/doctor", get(shell::doctor))
            .route("/api/doctor/ssh", post(shell::ssh_check))
            .route("/api/port-forward", post(transport::port_forward))
            .route("/api/port-forward/close", post(codex_preview::close))
            .route(
                "/api/upload",
                post(transport::upload).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
            )
            .with_state(self.clone())
    }
}

async fn config_get(State(remote): State<Remote>) -> Json<Value> {
    Json(remote.payload(&remote.config()))
}

async fn config_post(
    State(remote): State<Remote>,
    Extension(book): Extension<SharedBook>,
    Json(body): Json<Value>,
) -> Reply {
    // Serialize history and buffer changes with snapshots, taking the book before remote
    // state. The blocking task owns the guard even if the client disconnects.
    let resize = body.get("terminal_buffer_mb").is_some();
    let mut guard = if resize || body["restore_history"].is_boolean() {
        Some(book.lock_owned().await)
    } else {
        None
    };
    tokio::task::spawn_blocking(move || {
        let Json(mut result) = remote.save(&body, false)?;
        if resize && let Some(book) = guard.as_mut() {
            let limit = remote.buffer_limit();
            for t in book.terms.values_mut() {
                t.buffer.set_limit(limit);
            }
        }
        let mut cleared = false;
        if body["restore_history"] == false
            && let Some(book) = guard.as_mut()
        {
            for t in book.terms.values_mut() {
                t.encrypted = None;
                if t.restored_output.take().is_some() {
                    let _ = remote
                        .events
                        .send(json!({"type":"terminal","terminal":t.meta()}));
                }
                t.dirty = true;
            }
            cleared = crate::history::clear(&remote.file.with_file_name("state.json")).is_ok();
            remote.state.lock().unwrap().history_clear_failed = !cleared;
        }
        result["history_cleared"] = json!(cleared);
        Ok(Json(result))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error":"保存配置时发生内部错误"})),
        )
    })?
}

async fn select_profile(State(remote): State<Remote>, Json(body): Json<Value>) -> Reply {
    remote.save(&json!({"active_profile": body["profile_id"]}), true)
}
