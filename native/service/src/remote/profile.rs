use super::*;
use serde::{Deserialize, Serialize};
use std::net::Ipv6Addr;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Profile {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub jupyter_url: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub jupyter_allow_http: bool,
    pub ssh_target: String,
    pub ssh_port: u16,
    pub tmux: bool,
    pub integration: bool,
    pub remote_host: String,
    pub remote_port: u16,
    pub remote_ingress_host: String,
    #[serde(skip_serializing)]
    pub token_file: String,
    pub default_remote_cwd: String,
    pub files_host: String,
    pub upload_dir: String,
    pub tls: bool,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            jupyter_url: String::new(),
            jupyter_allow_http: false,
            ssh_target: String::new(),
            ssh_port: 0,
            tmux: false,
            integration: false,
            remote_host: String::new(),
            remote_port: 443,
            remote_ingress_host: String::new(),
            token_file: String::new(),
            default_remote_cwd: String::new(),
            files_host: String::new(),
            upload_dir: "/tmp/cmux-uploads".into(),
            tls: true,
        }
    }
}

fn name_valid(s: &str) -> bool {
    s.bytes()
        .enumerate()
        .all(|(i, b)| b.is_ascii_alphanumeric() || b == b'_' || (i > 0 && matches!(b, b'.' | b'-')))
        && !s.is_empty()
}

fn host(s: &str) -> Result<()> {
    ensure!(
        name_valid(s) || s.parse::<Ipv6Addr>().is_ok(),
        "服务器地址须为主机名或 IP 地址"
    );
    Ok(())
}

fn host_header(field: &str) -> Result<()> {
    if field.matches(':').count() == 1 {
        let (name, port) = field.split_once(':').unwrap();
        ensure!(
            port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().unwrap_or(0) > 0,
            "Host 端口无效"
        );
        host(name)
    } else {
        host(field)
    }
}

impl Profile {
    fn parse(mut raw: Value) -> Result<Self> {
        for (key, val) in raw.as_object_mut().context("服务器配置须为对象")? {
            if let Some(text) = val.as_str() {
                ensure!(!text.chars().any(char::is_control), "{key} 必须是单行文本");
                *val = json!(text.trim());
            }
        }
        let mut p: Self =
            serde_json::from_value(raw).map_err(|_| anyhow!("服务器配置包含未知字段或类型无效"))?;
        ensure!(
            !p.name.is_empty()
                && (1..=40).contains(&p.id.len())
                && p.id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')),
            "请填写服务器名称和有效的 ID"
        );
        if !p.jupyter_url.is_empty() {
            ensure!(
                p.ssh_target.is_empty()
                    && p.remote_host.is_empty()
                    && p.token_file.is_empty()
                    && p.files_host.is_empty()
                    && !p.tmux
                    && !p.integration,
                "Jupyter 服务器请单独配置"
            );
            p.jupyter_url = p.jupyter_base_url()?.into();
            return Ok(p);
        }
        ensure!(
            !p.remote_host.is_empty() || !p.ssh_target.is_empty(),
            "请设置 SSH 目标或 Codex 主机"
        );
        ensure!(p.remote_port > 0, "remote_port 端口无效");
        if !p.ssh_target.is_empty() {
            let mut target = p.ssh_target.as_str();
            if let Some((user, h)) = target.rsplit_once('@') {
                ensure!(name_valid(user), "SSH 用户名无效");
                target = h;
            }
            host(target)?;
        }
        if !p.remote_host.is_empty() {
            host(&p.remote_host)?;
            ensure!(!p.token_file.is_empty(), "请指定该服务器的令牌文件");
        }
        ensure!(
            p.files_host.is_empty() || !p.remote_host.is_empty(),
            "文件服务需要远程主机和令牌文件"
        );
        if p.remote_ingress_host.is_empty() {
            p.remote_ingress_host = p.remote_host.clone();
        }
        for h in [&p.remote_ingress_host, &p.files_host] {
            if !h.is_empty() {
                host_header(h)?;
            }
        }
        if p.upload_dir.is_empty() {
            p.upload_dir = Self::default().upload_dir;
        }
        ensure!(
            (p.default_remote_cwd.is_empty() || p.default_remote_cwd.starts_with('/'))
                && p.upload_dir.starts_with('/'),
            "远端目录必须为绝对路径"
        );
        Ok(p)
    }

    pub fn token(&self) -> Result<String> {
        let raw = fs::read_to_string(expand(&self.token_file)).context("令牌文件不可用")?;
        let token = raw.trim();
        ensure!(
            !token.is_empty() && token.bytes().all(|b| (32..=126).contains(&b)),
            "令牌文件不可用"
        );
        Ok(token.to_owned())
    }

    pub fn authority(&self) -> String {
        if self.remote_host.contains(':') {
            format!("[{}]:{}", self.remote_host, self.remote_port)
        } else {
            format!("{}:{}", self.remote_host, self.remote_port)
        }
    }

    pub fn binding(&self, kind: &str) -> Result<Value> {
        match kind {
            "jupyter" if !self.jupyter_url.is_empty() => Ok(json!([self.jupyter_url])),
            "ssh" if !self.ssh_target.is_empty() => {
                let mut binding = json!([self.ssh_target, self.ssh_port, self.tmux]);
                if self.integration {
                    binding.as_array_mut().unwrap().push(json!("helper"));
                }
                Ok(binding)
            }
            "codex" if !self.remote_host.is_empty() => Ok(json!([
                self.remote_host,
                self.remote_port,
                self.remote_ingress_host,
                self.tls
            ])),
            _ => bail!("{} 未配置 {kind}", self.name),
        }
    }

    pub fn same_connection(&self, other: &Self) -> bool {
        self.files_host == other.files_host
            && self.jupyter_url == other.jupyter_url
            && self.ssh_target == other.ssh_target
            && self.ssh_port == other.ssh_port
            && self.tmux == other.tmux
            && self.integration == other.integration
            && self.remote_host == other.remote_host
            && self.remote_port == other.remote_port
            && self.remote_ingress_host == other.remote_ingress_host
            && self.tls == other.tls
    }

    pub fn ssh_base(&self) -> Result<Vec<String>> {
        self.binding("ssh")?;
        let mut args = [
            "ssh",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "ConnectTimeout=15",
        ]
        .map(String::from)
        .to_vec();
        if self.ssh_port > 0 {
            args.extend(["-p".into(), self.ssh_port.to_string()]);
        }
        Ok(args)
    }

    pub fn ssh(&self, spec: &Value) -> Result<Vec<String>> {
        let mut args = self.ssh_base()?;
        args.extend(["-tt".into(), self.ssh_target.clone()]);
        let cwd = field(spec, "remote_cwd");
        ensure!(
            cwd.is_empty() || (cwd.starts_with('/') && !cwd.chars().any(char::is_control)),
            "SSH 目录必须是绝对路径"
        );
        let session = field(spec, "tmux_session");
        if self.tmux {
            ensure!(
                session.strip_prefix("cmux-").is_some_and(|s| s.len() == 32
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())),
                "tmux 会话标识无效"
            );
        }
        if self.integration {
            // Restrict changes to the helper's private directory and this shell.
            let mut steps=vec![
                r#"set -e; original_umask=$(umask); umask 077; bin="$HOME/.local/share/cmux-win/bin"; mkdir -p "$bin"; file=$(mktemp "$bin/cmux.XXXXXXXX"); trap 'rm -f "$file"' EXIT"#.into(),
                format!(r#"printf '%s\n' {} > "$file""#,include_str!("helper.sh").lines().map(quote).collect::<Vec<_>>().join(" ")),
                r#"chmod 700 "$file"; mv -f "$file" "$bin/cmux"; umask "$original_umask"; export PATH="$bin:$PATH" CMUX_WIN_REMOTE=1"#.into(),
            ];
            if !cwd.is_empty() {
                steps.push(format!("cd {}", quote(cwd)));
            }
            if self.tmux {
                steps.push(r#"command -v tmux >/dev/null || { echo "Install tmux or turn off session persistence"; exit 1; }"#.into());
                steps.push(format!(
                    r#"exec tmux new-session -A -s {session} -e "PATH=$PATH" -e CMUX_WIN_REMOTE=1"#
                ));
            } else {
                steps.push(r#"exec "$SHELL" -i"#.into());
            }
            args.push(format!("sh -c {}", quote(&steps.join("; "))));
        } else if self.tmux {
            let mut command = format!("exec tmux new-session -A -s {session}");
            if !cwd.is_empty() {
                command.push_str(&format!(" -c {}", quote(cwd)));
            }
            args.push(command);
        } else if !cwd.is_empty() {
            args.push(format!(r#"cd {} && exec "$SHELL" -l"#, quote(cwd)));
        }
        Ok(args)
    }
}

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r#"'"'"'"#))
}

pub(super) fn profiles(cfg: &Value) -> Result<Vec<Profile>> {
    let mut default = json!({"id":"default","name":"默认服务器"});
    for key in [
        "remote_host",
        "remote_port",
        "remote_ingress_host",
        "token_file",
        "default_remote_cwd",
        "files_host",
        "upload_dir",
        "tls",
    ] {
        default[key] = cfg[key].clone();
    }
    let mut list = vec![Profile::parse(default)?];
    for raw in cfg["profiles"].as_array().context("profiles 必须是列表")? {
        let p = Profile::parse(raw.clone())?;
        ensure!(
            !list.iter().any(|entry| entry.id == p.id),
            "服务器 ID 重复或保留"
        );
        list.push(p);
    }
    ensure!(
        list.iter().any(|p| p.id == cfg["active_profile"]),
        "当前服务器不存在"
    );
    Ok(list)
}
