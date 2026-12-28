//! Per-PTY program status. Only a root report can describe the user's turn.
use super::*;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};

#[derive(Default, PartialEq, Eq)]
pub(super) enum Source {
    #[default]
    Terminal,
    Process,
    Proxy,
    Program,
}

impl Source {
    pub(super) fn label(&self) -> &'static str {
        match self {
            Self::Terminal => "terminal",
            Self::Process => "process",
            Self::Proxy => "proxy",
            Self::Program => "program",
        }
    }
}

pub(super) struct Report<'a> {
    state: &'a str,
    app: Option<&'a str>,
    detail: &'a str,
}

fn valid_text(value: &str, limit: usize) -> bool {
    if value.len() > limit.div_ceil(3) * 4 {
        return false;
    }
    STANDARD
        .decode(value)
        .or_else(|_| STANDARD_NO_PAD.decode(value))
        .is_ok_and(|bytes| {
            bytes.len() <= limit
                && std::str::from_utf8(&bytes).is_ok_and(|s| !s.chars().any(char::is_control))
        })
}

fn valid_app(app: &str) -> bool {
    (1..=32).contains(&app.len())
        && app
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.+-".contains(&b))
}

impl<'a> Report<'a> {
    fn new(state: &'a str, app: Option<&'a str>, detail: &'a str) -> Option<Self> {
        let state = match state {
            "waiting" | "approval" => "blocked",
            "idle" | "working" | "blocked" | "done" | "error" | "clear" => state,
            _ => return None,
        };
        Some(Self { state, app, detail })
    }

    // https://www.superlogical.com/rex/docs/build/program-status
    // Keep legacy "state=approval Check: build" messages, but never display
    // or persist encoded msg/title fields, which may contain prompt text.
    pub(super) fn parse(body: &'a str) -> Option<Self> {
        let mut state = None;
        let mut app = None;
        let mut detail = "";
        let mut remaining = body;
        while !remaining.is_empty() {
            let current = remaining;
            let (pair, rest) = current.split_once(':').unwrap_or((current, ""));
            remaining = rest;
            let Some((key, raw)) = pair.split_once('=') else {
                continue;
            };
            let key = key.trim();
            if key == "id" || key.len() > 16 {
                return None;
            }
            let raw = raw.trim_start();
            let value = if matches!(key, "state" | "app")
                && let Some((head, _)) = raw.trim_end().split_once(char::is_whitespace)
            {
                let message = current[pair.len() - raw.len() + head.len()..].trim();
                if !message.contains('=') && !message.chars().any(char::is_control) {
                    detail = message;
                }
                head
            } else {
                raw.trim_end()
            };
            match key {
                "state" => state = Some(value),
                "app" if value.len() > 32 => return None,
                "app" => app = valid_app(value).then_some(value),
                "msg" if !valid_text(value, 2048) => return None,
                "title" if !valid_text(value, 192) => return None,
                _ => {}
            }
        }
        Self::new(state?, app, detail)
    }
}

impl Term {
    pub(super) fn answer_probe(&self) {
        // Reply before forwarding the next DA query to a renderer. History
        // replay and multiple attached windows must not send extra replies.
        if let Some(writer) = &self.writer {
            let _ = writer.try_send(
                frame(b"\x1b]7501;?:states=idle,working,done,blocked,error\x1b\\").unwrap(),
            );
        }
    }

    pub(super) fn apply_report(&mut self, report: Report, notices: &mut Vec<Value>) -> bool {
        let Report { state, app, detail } = report;
        if state == "clear" {
            if self.source != Source::Program
                || (app.is_some() && self.program.is_some() && app != self.program.as_deref())
            {
                return false;
            }
            self.reset_activity();
            return true;
        }
        if let Some(program) = app {
            self.remember_agent(program, None);
        }
        let transition = self.source != Source::Program || self.state != state;
        if !transition && self.detail == detail && self.program.as_deref() == app {
            return false;
        }
        self.source = Source::Program;
        self.program = app.map(str::to_owned);
        self.state = state.into();
        self.detail = detail.into();
        if transition && matches!(state, "blocked" | "done" | "error") {
            notices.push(json!({"title":s(&self.spec,"title"),"message":detail,
                "terminal_id":self.tid,"state":state,"program":app}));
        }
        true
    }

    pub fn hook(&mut self, body: &Value, notices: &mut Vec<Value>) -> Result<bool> {
        ensure!(
            self.alive() && body["generation"].as_u64() == Some(self.generation),
            "终端已切换"
        );
        let app = s(body, "app");
        ensure!(
            matches!(app, "kimi-code" | "claude-code" | "gemini-cli" | "codex"),
            "无效的程序"
        );
        let report = Report::new(s(body, "state"), Some(app), "").context("无效的程序状态")?;
        let before = self.recovery_meta();
        if report.state != "clear" {
            self.track_directory(s(body, "cwd"));
            // A new session may lack an ID. Never inherit the last conversation
            // just because it used the same program in the same directory.
            let session = body["session_id"]
                .as_str()
                .or_else(|| (body["session_start"] == true).then_some(""));
            self.remember_agent(app, session);
        }
        Ok(self.apply_report(report, notices) || before != self.recovery_meta())
    }

    pub(super) fn reset_activity(&mut self) {
        self.source = Source::Terminal;
        self.program = None;
        self.state = "idle".into();
        self.detail.clear();
    }

    pub(super) fn observe_shell(&mut self, active: bool) -> bool {
        if active && self.source == Source::Terminal && self.state == "idle" {
            self.source = Source::Process;
            self.state = "working".into();
            self.detail = "本机终端有子进程正在运行".into();
            return true;
        }
        // A return to the shell ends the program's ownership of this tab.
        // Its result remains visible in the notification center.
        if !active
            && (self.source == Source::Process
                || (self.source == Source::Program && self.program.is_some()))
        {
            self.reset_activity();
            return true;
        }
        false
    }
}
