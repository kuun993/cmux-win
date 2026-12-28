//! Per-tab local recovery. Keep the saved launcher separate from a shell's
//! reported directory; a custom script may itself use a relative cd.
use super::*;

#[derive(Default)]
pub(super) struct Recovery {
    directory: String,
    program: String,
    session: String,
}

fn agent_command(program: &str) -> Option<&'static str> {
    match program {
        "kimi" | "kimi-code" => Some("kimi --session"),
        "claude" | "claude-code" => Some("claude --resume"),
        "codex" | "codex-cli" => Some("codex resume"),
        "gemini" | "gemini-cli" => Some("gemini --resume"),
        _ => None,
    }
}

// Never pass free-form terminal or hook text to a command interpreter.
pub(crate) fn valid_session(program: &str, session: &str) -> bool {
    let id = if matches!(program, "kimi" | "kimi-code") {
        session.strip_prefix("session_").unwrap_or(session)
    } else {
        session
    };
    remote::valid_thread(id)
}

fn safe_directory(path: &str, unix: bool) -> bool {
    if path.len() > 4096
        || path
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
    {
        return false;
    }
    if unix {
        path.starts_with('/') && !path.starts_with("//")
    } else {
        // An escape sequence must never make us probe a network share or device.
        let b = path.as_bytes();
        b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && matches!(b[2], b'/' | b'\\')
            && !path[2..].contains([':', '"', '<', '>', '|', '*', '?'])
    }
}

impl Term {
    fn local(&self) -> bool {
        matches!(s(&self.spec, "kind"), "shell" | "custom")
    }

    fn unix_path(&self) -> bool {
        !cfg!(windows) || self.spec["shell_profile"] == "wsl"
    }

    pub(super) fn track_directory(&mut self, path: &str) -> bool {
        if !self.local()
            || !safe_directory(path, self.unix_path())
            || self.recovery.directory == path
        {
            return false;
        }
        self.recovery = Recovery {
            directory: path.into(),
            ..Default::default()
        };
        true
    }

    pub(super) fn directory_report(&mut self, name: &[u8], text: &str) -> bool {
        if !self.local() {
            return false;
        }
        let mut path = if name == b"7;" {
            if !text.starts_with("file://") || text.chars().any(char::is_control) {
                return false;
            }
            let Ok(url) = url::Url::parse(text) else {
                return false;
            };
            if url.scheme() != "file"
                || url.host().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return false;
            }
            // File URLs are percent-encoded. A WSL path is a Unix path even
            // when the service runs on Windows.
            let Ok(decoded) = percent_encoding::percent_decode_str(url.path()).decode_utf8() else {
                return false;
            };
            decoded.into_owned()
        } else {
            text.strip_prefix('"')
                .and_then(|p| p.strip_suffix('"'))
                .unwrap_or(text)
                .to_owned()
        };
        if !self.unix_path() {
            let b = path.as_bytes();
            if b.len() >= 4 && b[0] == b'/' && b[2] == b':' {
                path.remove(0);
            } else if self.spec["shell_profile"] == "gitbash"
                && b.len() >= 3
                && b[0] == b'/'
                && b[1].is_ascii_alphabetic()
                && b[2] == b'/'
            {
                path = format!("{}:{}", (b[1] as char).to_ascii_uppercase(), &path[2..]);
            }
            path = path.replace('/', "\\");
        }
        self.track_directory(&path)
    }

    pub(super) fn remember_agent(&mut self, program: &str, session: Option<&str>) {
        if !self.local() || agent_command(program).is_none() {
            return;
        }
        if self.recovery.program != program {
            self.recovery.session.clear();
            self.recovery.program = program.into();
        }
        if let Some(session) = session {
            self.recovery.session = if valid_session(program, session) {
                session.into()
            } else {
                String::new()
            };
        }
    }

    pub fn save_recovery(&self, record: &mut Value) {
        if self.local() {
            let r = &self.recovery;
            record["recovery"] = json!({"cwd":r.directory, "launch":self.launch_directory, "program":r.program,"session_id":r.session});
        }
    }

    pub fn load_recovery(&mut self, record: &Value) {
        if !self.local() {
            return;
        }
        if let Some(launch) = record["launch"].as_str()
            && (safe_directory(launch, self.unix_path())
                || (launch.is_empty() && self.spec["shell_profile"] == "wsl"))
        {
            self.launch_directory = Some(launch.into());
        }
        self.track_directory(s(record, "cwd"));
        self.remember_agent(s(record, "program"), record["session_id"].as_str());
    }

    fn resume_command(&self) -> Option<String> {
        let r = &self.recovery;
        let command = agent_command(&r.program)?;
        if valid_session(&r.program, &r.session) {
            Some(format!("{command} {}", r.session))
        } else if command == "gemini --resume" {
            // Without an ID Gemini selects the most recent session, not a picker.
            None
        } else {
            Some(command.into())
        }
    }

    pub(super) fn recovery_meta(&self) -> Value {
        if !self.local() {
            return Value::Null;
        }
        let r = &self.recovery;
        let fallback = self
            .launch_directory
            .as_deref()
            .unwrap_or_else(|| s(&self.spec, "local_cwd"));
        let cwd = if r.directory.is_empty() {
            fallback
        } else {
            &r.directory
        };
        json!({"cwd":cwd, "observed":!r.directory.is_empty(),"program":r.program,
            "resume_command":self.resume_command(),"has_session":!r.session.is_empty()})
    }

    // Use a temporary launch specification so retrying a saved script never
    // replaces its original working directory, command or workspace template.
    pub fn recovery_launch(&self, mode: &str) -> Result<Value> {
        let mut spec = self.spec.clone();
        if mode.is_empty() && spec["kind"] != "shell" {
            return Ok(spec);
        }
        ensure!(
            self.local() && matches!(mode, "" | "shell" | "home" | "agent"),
            "无效的恢复方式"
        );
        spec["kind"] = json!("shell");
        spec["command"] = Value::Null;
        if mode == "home" {
            spec["local_cwd"] = Value::Null;
        } else if !self.recovery.directory.is_empty() {
            spec["local_cwd"] = json!(self.recovery.directory);
        } else if let Some(dir) = &self.launch_directory {
            spec["local_cwd"] = json!(dir);
        }
        if mode == "agent" {
            let command = self.resume_command().context("没有可恢复的会话")?;
            spec["kind"] = json!("custom");
            spec["command"] = json!(command);
        }
        Ok(spec)
    }

    pub(super) fn started_local(&mut self, launch: &Value, cwd: &Path) {
        if !self.local() {
            return;
        }
        let dir = if launch["shell_profile"] == "wsl" {
            s(launch, "local_cwd")
        } else {
            cwd.to_str().unwrap_or_default()
        };
        if dir != self.recovery.directory {
            self.recovery = Recovery::default();
        }
        if launch["kind"] == "shell" {
            self.recovery.program.clear();
            self.recovery.session.clear();
        }
        self.launch_directory = Some(dir.into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragmented_directory_reports_are_local_and_do_not_generate_notifications() {
        let mut t = Term::new("w", json!({"kind":"shell","shell_profile":"wsl"}), 4096);
        for byte in b"\x1b]7;file:///work/hello%20world\x1b\\" {
            assert!(t.observe(&[*byte]).1.is_empty());
        }
        assert_eq!(t.recovery_meta()["cwd"], "/work/hello world");
        assert!(t.observe(b"\x1b]9;9;\"/next dir\"\x07").1.is_empty());
        assert_eq!(
            t.recovery_launch("shell").unwrap()["local_cwd"],
            "/next dir"
        );
        for invalid in ["file://server/share", "file:relative", "file:///bad%0Apath"] {
            assert!(!t.directory_report(b"7;", invalid));
        }
        for invalid in ["//server/share", "../relative", "~", "/foo\u{202e}bar"] {
            assert!(!t.directory_report(b"9;9;", invalid));
        }
        assert!(safe_directory(r"D:\gzg 专 项", false));
        assert!(!safe_directory(r"\\server\work", false));
        let mut ssh = Term::new("w", json!({"kind":"ssh"}), 4096);
        assert!(!ssh.directory_report(b"9;9;", "/tmp"));
        assert!(ssh.recovery_meta().is_null());
        assert!(ssh.recovery_launch("agent").is_err());
    }

    #[test]
    fn session_start_does_not_inherit_an_unrelated_conversation() {
        let mut t = Term::new("w", json!({"kind":"shell"}), 4096);
        t.writer = Some(mpsc::channel(1).0);
        let mut event = json!({"generation":0,"app":"kimi-code","state":"idle",
            "session_id":"session_26bbac3f-4e4a-4763-9585-decbd2b5c1ba","session_start":true});
        t.hook(&event, &mut vec![]).unwrap();
        t.observe(b"\x1b]7501;state=working:app=kimi-code\x07");
        assert_eq!(
            t.recovery_launch("agent").unwrap()["command"],
            "kimi --session session_26bbac3f-4e4a-4763-9585-decbd2b5c1ba"
        );
        event["session_id"] = Value::Null;
        t.hook(&event, &mut vec![]).unwrap();
        assert_eq!(
            t.recovery_launch("agent").unwrap()["command"],
            "kimi --session"
        );
        t.load_recovery(&json!({"program":"claude-code","session_id":"bad && exit"}));
        assert_eq!(
            t.recovery_launch("agent").unwrap()["command"],
            "claude --resume"
        );
        t.load_recovery(&json!({"program":"gemini-cli"}));
        assert!(t.recovery_launch("agent").is_err());
    }

    #[test]
    fn custom_scripts_and_new_shells_use_different_directories() {
        let spec = json!({"kind":"custom","shell_profile":"wsl","local_cwd":"/work","command":"cd project && run"});
        let mut t = Term::new("w", spec.clone(), 4096);
        t.track_directory("/work/project");
        assert_eq!(t.recovery_launch("").unwrap(), spec);
        let plain = t.recovery_launch("shell").unwrap();
        assert_eq!(plain["local_cwd"], "/work/project");
        assert!(plain["command"].is_null());
        let home = t.recovery_launch("home").unwrap();
        t.started_local(&home, Path::new("/"));
        assert_eq!(t.recovery_meta()["cwd"], "");
        assert_eq!(t.recovery_launch("").unwrap(), spec);
    }
}
