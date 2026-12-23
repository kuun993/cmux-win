mod agent_hook;

use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use clap::Parser;
use reqwest::Method;

// Global CLI hooks also run outside cmux. Dispatch before loading paths,
// creating a data directory, or consulting any saved service configuration.
pub async fn run(mut args: Vec<String>) -> Result<()> {
    if args.first().is_some_and(|x| x == "--json") {
        args.remove(0);
    }
    match args.first().map(String::as_str) {
        Some("agent-hook") => {
            if let [_, name] = args.as_slice() {
                agent_hook::report(name).await;
            }
            Ok(())
        }
        Some("agent-hook-config") => {
            ensure!(
                args.len() == 2,
                "agent-hook-config claude|gemini|codex|kimi"
            );
            println!("{}", agent_hook::config(&args[1])?);
            Ok(())
        }
        _ => Client::new(&Paths::load()?)?.run(args).await,
    }
}

pub struct Client {
    base: String,
    client: reqwest::Client,
}
#[derive(Parser)]
#[command(
    name = "cmux browser",
    about = "Control browser surfaces (open, goto, list, close, snapshot, eval, wait, screenshot, click, fill, type, key)"
)]
struct Browser {
    action: String,
    #[arg(long)]
    surface: Option<String>,
    #[arg(long)]
    remote: bool,
    #[arg(long, alias = "profile-id")]
    profile: Option<String>,
    #[arg(long)]
    json: bool,
    #[arg(long)]
    full_page: bool,
    #[arg(long, conflicts_with = "text")]
    selector: Option<String>,
    #[arg(long)]
    text: Option<String>,
    #[arg(short,long,aliases=["output","path"])]
    out: Option<PathBuf>,
    #[arg(num_args=0..=2)]
    args: Vec<String>,
}
fn arg(args: &[String], n: usize) -> Result<&str> {
    Ok(args.get(n).context("Missing command argument")?)
}
fn show(node: &Value, terms: &Value) {
    if node["type"] == "split" {
        show(&node["a"], terms);
        show(&node["b"], terms)
    } else if let Some(tabs) = node["tabs"].as_array() {
        for (i, tid) in tabs.iter().enumerate() {
            let t = &terms[tid.as_str().unwrap_or_default()];
            println!(
                "  {} pane {}  tab {}  {}  [{}]",
                if node["active"] == i { "*" } else { " " },
                s(node, "id"),
                tid.as_str().unwrap_or_default(),
                s(t, "title"),
                s(t, "state")
            );
        }
    }
}
impl Client {
    pub fn new(p: &Paths) -> Result<Self> {
        Ok(Self {
            base: p.url() + "/api/",
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(40))
                .build()?,
        })
    }
    pub async fn ready(&self) -> bool {
        self.ready_info().await.is_some()
    }
    pub async fn ready_info(&self) -> Option<Value> {
        let response = self
            .client
            .get(format!("{}ready", self.base))
            .timeout(Duration::from_secs(2))
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let info = response.json::<Value>().await.ok()?;
        (info["app"] == "cmux-win").then_some(info)
    }
    async fn request(&self, m: Method, path: &str, data: Value) -> Result<Value> {
        let mut req = self.client.request(m, format!("{}{}", self.base, path));
        if path == "browser" {
            req = req.header("x-cmux-browser", "1");
        }
        if !data.is_null() {
            req = req.json(&data)
        }
        let res = req.send().await.context("请先启动 cmux-win")?;
        let status = res.status();
        let v = res.json::<Value>().await?;
        ensure!(status.is_success(), "{}: {}", status, s(&v, "error"));
        Ok(v)
    }
    async fn get(&self, path: &str) -> Result<Value> {
        self.request(Method::GET, path, Value::Null).await
    }
    pub async fn post(&self, path: &str, data: Value) -> Result<Value> {
        self.request(Method::POST, path, data).await
    }
    async fn browser(&self, mut args: Vec<String>) -> Result<Value> {
        if args.first().is_some_and(|v| v.starts_with("surface:")) {
            args.insert(0, "--surface".into())
        }
        let opts = Browser::parse_from(std::iter::once("cmux browser".to_owned()).chain(args));
        let action = match opts.action.as_str() {
            "new" => "open",
            "navigate" => "goto",
            "key" => "press",
            "get-url" => "url",
            v => v,
        };
        let mut body = json!({"action":action});
        if let Some(surface) = opts.surface {
            ensure!(!matches!(action, "open" | "list"), "use goto --surface");
            body["surface"] = json!(surface);
        }
        let first = || arg(&opts.args, 0);
        let mut out = None;
        match action {
            "open" | "goto" => {
                let raw = first()?.trim();
                let mut url = url::Url::parse(&if raw.parse::<u16>().is_ok() {
                    format!("http://localhost:{raw}")
                } else if !raw.contains("://") {
                    format!("http://{raw}")
                } else {
                    raw.to_owned()
                })?;
                ensure!(
                    matches!(url.scheme(), "http" | "https")
                        && url.has_host()
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.port() != Some(0)
                        && !raw.contains('\\'),
                    "Expected HTTP(S) URL without credentials"
                );
                if opts.remote || opts.profile.is_some() {
                    ensure!(
                        matches!(
                            url.host_str(),
                            Some("localhost" | "[::1]" | "0.0.0.0" | "127.0.0.1")
                        ),
                        "Remote forwarding requires localhost"
                    );
                    let mut request = json!({"port":url.port_or_known_default()});
                    if let Some(profile) = opts.profile {
                        ensure!(!profile.is_empty(), "Empty profile");
                        request["profile_id"] = json!(profile);
                        body["profile_id"] = json!(profile);
                    }
                    let result = self.post("port-forward", request).await?;
                    let port = u16::try_from(result["local_port"].as_u64().context("port")?)?;
                    url.set_host(Some("127.0.0.1"))?;
                    url.set_port(Some(port))
                        .map_err(|_| anyhow::anyhow!("port"))?;
                }
                body["url"] = json!(url.as_str());
            }
            "eval" => body["expression"] = json!(first()?),
            "press" => body["key"] = json!(first()?),
            "click" | "dblclick" | "hover" | "focus" | "check" | "uncheck" | "fill" | "type"
            | "select" => {
                body["target"] = json!(first()?);
                if matches!(action, "fill" | "type" | "select") {
                    body["value"] = json!(arg(&opts.args, 1)?);
                }
            }
            "wait" => {
                if let Some(target) = opts.selector {
                    body["target"] = json!(target);
                }
                if let Some(text) = opts.text {
                    body["text"] = json!(text);
                }
            }
            "screenshot" => {
                ensure!(
                    opts.out.is_none() || opts.args.is_empty(),
                    "Specify one screenshot path"
                );
                out = opts.out.or_else(|| opts.args.first().map(PathBuf::from));
                body["full_page"] = json!(opts.full_page);
            }
            "list" | "close" | "snapshot" | "reload" | "back" | "forward" | "url" => {}
            _ => bail!("Unknown browser command"),
        }
        let mut result = self.post("browser", body).await?;
        if action == "screenshot" {
            let data = STANDARD.decode(s(&result, "png"))?;
            let path = match out {
                Some(f) => std::path::absolute(f)?,
                None => {
                    tempfile::Builder::new()
                        .prefix("cmux-")
                        .suffix(".png")
                        .tempfile()?
                        .keep()?
                        .1
                }
            };
            fs::write(&path, data)?;
            result.as_object_mut().unwrap().remove("png");
            result["path"] = json!(path);
        }
        Ok(result)
    }
    async fn run(&self, mut args: Vec<String>) -> Result<()> {
        let cmd = args.first().cloned().unwrap_or_default();
        let mut body = json!({});
        if matches!(cmd.as_str(), "new" | "tab" | "split")
            && args.get(1).is_none_or(|x| x != "cmd")
            && let Some(i) = args.iter().position(|v| v == "--profile")
        {
            body["profile_id"] = json!(arg(&args, i + 1)?);
            args.drain(i..i + 2);
        }
        let a = |n| arg(&args, n);
        match cmd.as_str() {
            "" | "help" | "--help" | "-h" => println!(
                "cmux status | doctor | resources | profiles [id] | list | new shell|cmd|ssh|codex|wsl [args] | tab | split | activate | close | send | read | notify | browser --help\ncmux agent-hook-config claude|gemini|codex|kimi\ncmux agent-hook claude|gemini|codex|kimi < event.json"
            ),
            "status" | "doctor" | "resources" => {
                println!("{}", serde_json::to_string_pretty(&self.get(&cmd).await?)?)
            }
            "browser" => println!("{}", self.browser(args[1..].to_vec()).await?),
            "profiles" if args.len() > 1 => println!(
                "{}",
                s(
                    &self
                        .post("profiles/select", json!({"profile_id":a(1)?}))
                        .await?,
                    "active_profile"
                )
            ),
            "profiles" => {
                let v = self.get("status").await?;
                for p in v["profiles"].as_array().context("profiles")? {
                    println!(
                        "{} {} {} {}",
                        if p["id"] == v["active_profile"] {
                            "*"
                        } else {
                            " "
                        },
                        s(p, "id"),
                        s(p, "name"),
                        if s(p, "ssh_target").is_empty() {
                            s(p, "remote_host")
                        } else {
                            s(p, "ssh_target")
                        }
                    );
                }
            }
            "list" => {
                let v = self.get("state").await?;
                println!("active_workspace: {}", s(&v, "active_workspace"));
                for w in v["workspaces"].as_array().context("workspaces")? {
                    println!("workspace {}  {}", s(w, "id"), s(w, "name"));
                    show(&w["layout"], &v["terminals"]);
                }
            }
            "new" => {
                let kind = a(1).unwrap_or("codex");
                body["kind"] = json!(kind);
                let mut idx = 2;
                match kind {
                    "wsl" => {
                        body = json!({"kind":"shell","shell_profile":"wsl","wsl_distro":a(2)?});
                        idx = 3;
                    }
                    "cmd" => {
                        body = json!({"kind":"custom","command":args[2..].join(" ")});
                    }
                    "ssh" if body["profile_id"].is_null() && args.len() > 2 => {
                        body["profile_id"] = json!(a(2)?);
                        idx = 3;
                    }
                    _ => {}
                }
                if let Some(dir) = args.get(idx)
                    && kind != "cmd"
                {
                    body[if matches!(kind, "shell" | "wsl") {
                        "local_cwd"
                    } else {
                        "remote_cwd"
                    }] = json!(dir)
                }
                let v = self.post("workspaces", body).await?;
                println!(
                    "workspace {} terminal {}",
                    s(&v["workspace"], "id"),
                    s(&v["terminal"], "id")
                );
            }
            "tab" | "split" => {
                body["pane_id"] = json!(a(2)?);
                let action = if cmd == "split" {
                    body["dir"] = json!(a(3)?);
                    body["kind"] = json!(a(4).unwrap_or("codex"));
                    "split"
                } else {
                    body["kind"] = json!(a(3)?);
                    if let Ok(dir) = a(4) {
                        body["remote_cwd"] = json!(dir)
                    }
                    "terminals"
                };
                let v = self
                    .post(&format!("workspaces/{}/{action}", a(1)?), body)
                    .await?;
                println!("terminal {}", s(&v["terminal"], "id"));
            }
            "activate" => {
                self.post(&format!("workspaces/{}/activate", a(1)?), body)
                    .await?;
                println!("ok");
            }
            "notify" => {
                let v=self.post("notify",json!({"title":a(1).unwrap_or("通知"),"message":args.get(2..).unwrap_or_default().join(" ")})).await?;
                println!("ok {}", s(&v["notification"], "id"))
            }
            "send" => {
                let tid = a(1)?;
                let mut text = args[2..].join(" ");
                for (end, last) in [("\\r", "\r"), ("\\n", "\n")] {
                    if let Some(t) = text.strip_suffix(end) {
                        text = format!("{t}{last}");
                    }
                }
                self.post(&format!("terminals/{tid}/input"), json!({"data":text}))
                    .await?;
                println!("ok");
            }
            "read" => {
                let v = self
                    .get(&format!(
                        "terminals/{}/output?tail={}&strip=1",
                        a(1)?,
                        a(2).unwrap_or("8192").parse::<u32>()?
                    ))
                    .await?;
                print!("{}", s(&v, "text"));
            }
            "close" => {
                self.request(
                    Method::DELETE,
                    &format!("workspaces/{}", a(1)?),
                    Value::Null,
                )
                .await?;
                println!("ok");
            }
            _ => bail!("Unknown cmux command"),
        }
        Ok(())
    }
}
