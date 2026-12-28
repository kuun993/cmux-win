//! Optional command hooks. Only send status and bounded session metadata to
//! the local service. Never print hook output or participate in approvals.
use super::*;
use serde::Deserialize;
use std::io::{self, IsTerminal, Read};

struct Agent {
    app: &'static str,
    events: &'static [(&'static str, &'static str)],
}

fn agent(name: &str) -> Option<Agent> {
    // Keep subscriptions and accepted events together. An individual failed
    // tool can still be followed by a successful turn.
    Some(match name {
        "claude" => Agent {
            app: "claude-code",
            events: &[
                ("SessionStart", "idle"),
                ("UserPromptSubmit", "working"),
                ("PermissionRequest", "blocked"),
                ("Notification", "blocked"),
                ("PostToolUse", "working"),
                ("PostToolUseFailure", "working"),
                ("Elicitation", "blocked"),
                ("ElicitationResult", "working"),
                ("Stop", "done"),
                ("StopFailure", "error"),
                ("Interrupt", "idle"),
                ("SessionEnd", "clear"),
            ],
        },
        "gemini" => Agent {
            app: "gemini-cli",
            events: &[
                ("SessionStart", "idle"),
                ("BeforeAgent", "working"),
                ("Notification", "blocked"),
                ("AfterTool", "working"),
                ("AfterAgent", "done"),
                ("SessionEnd", "clear"),
            ],
        },
        "codex" => Agent {
            app: "codex",
            events: &[
                ("SessionStart", "idle"),
                ("UserPromptSubmit", "working"),
                ("PermissionRequest", "blocked"),
                ("PostToolUse", "working"),
                ("Stop", "done"),
                ("Interrupt", "idle"),
                ("SessionEnd", "clear"),
            ],
        },
        "kimi" => Agent {
            app: "kimi-code",
            events: &[
                ("SessionStart", "idle"),
                ("UserPromptSubmit", "working"),
                ("TurnStarted", "working"),
                ("PermissionRequest", "blocked"),
                ("PermissionResult", "working"),
                ("Stop", "done"),
                ("StopFailure", "error"),
                ("Interrupt", "idle"),
                ("SessionEnd", "clear"),
            ],
        },
        _ => return None,
    })
}

#[derive(Deserialize)]
struct Event {
    hook_event_name: String,
    cwd: Option<String>,
    session_id: Option<String>,
    agent_id: Option<String>,
    source: Option<String>,
    notification_type: Option<String>,
    is_interrupt: Option<bool>,
}

impl Agent {
    fn state(&self, event: &Event) -> Option<&'static str> {
        // Claude's --agent can set agent_type on the main conversation too.
        // Kimi explicitly tags main-agent events; session events have no ID.
        if let Some(id) = &event.agent_id
            && !(self.app == "kimi-code" && id == "main")
        {
            return None;
        }
        let name = event.hook_event_name.as_str();
        match name {
            "SessionStart" if event.source.as_deref() == Some("compact") => return None,
            "PostToolUseFailure" if event.is_interrupt == Some(true) => return None,
            "Notification" => match (self.app, event.notification_type.as_deref()) {
                ("gemini-cli", Some("ToolPermission"))
                | (
                    "claude-code",
                    Some("permission_prompt" | "elicitation_dialog" | "elicitation_url_dialog"),
                ) => {}
                _ => return None,
            },
            _ => {}
        }
        self.events
            .iter()
            .find_map(|&(key, state)| (name == key).then_some(state))
    }
}

fn read_event(input: impl Read) -> Option<Event> {
    const LIMIT: u64 = 1024 * 1024;
    let mut buf = Vec::new();
    let len = input.take(LIMIT + 1).read_to_end(&mut buf).ok()?;
    if len as u64 > LIMIT {
        return None;
    }
    serde_json::from_slice(&buf).ok()
}

fn stdin_event() -> Option<Event> {
    if io::stdin().is_terminal() {
        return None;
    }
    // A hook provider may leave its pipe open. Tokio waits for a blocking
    // stdin read on shutdown, so let a detached reader own the pipe.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .spawn(move || {
            let _ = tx.send(read_event(io::stdin().lock()));
        })
        .ok()?;
    rx.recv_timeout(Duration::from_millis(500)).ok()?
}

fn target(tid: &str, generation: &str, port: &str) -> Option<(String, u64)> {
    let port = port.parse::<u16>().ok()?;
    let generation = generation.parse::<u64>().ok()?;
    if port == 0
        || generation == 0
        || tid.is_empty()
        || tid.len() > 128
        || !tid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return None;
    }
    Some((
        format!("http://127.0.0.1:{port}/api/terminals/{tid}/agent-state"),
        generation,
    ))
}

pub(super) async fn report(name: &str) -> Option<()> {
    let agent = agent(name)?;
    let (url, generation) = target(
        &env::var("CMUX_WIN_TERMINAL_ID").ok()?,
        &env::var("CMUX_WIN_GENERATION").ok()?,
        &env::var("CMUX_WIN_PORT").ok()?,
    )?;
    let event = stdin_event()?;
    let state = agent.state(&event)?;
    let cwd = event
        .cwd
        .filter(|v| v.len() <= 4096 && !v.chars().any(char::is_control));
    let session_id = event
        .session_id
        .filter(|v| crate::terminal::valid_session(agent.app, v));
    let _ = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(400))
        .build()
        .ok()?
        .post(url)
        .json(&json!({"generation":generation, "app":agent.app, "state":state,
                     "cwd":cwd,"session_id":session_id,"session_start":event.hook_event_name == "SessionStart"}))
        .send()
        .await;
    Some(())
}

pub(super) fn config(name: &str) -> Result<String> {
    let mut exe = env::current_exe()?;
    // The installed launcher follows upgrades via bin/current.txt.
    if let Some(dir) = exe.parent()
        && dir.join("installed.json").is_file()
        && let Some(root) = dir.parent()
    {
        let launcher = root.join("bin/cmux-win.exe");
        if launcher.is_file() {
            exe = launcher;
        }
    }
    config_for(name, exe.to_str().context("无效的程序路径")?, cfg!(windows))
}

fn config_for(name: &str, exe: &str, windows: bool) -> Result<String> {
    let agent = agent(name).context("agent-hook-config claude|gemini|codex|kimi")?;
    ensure!(!exe.chars().any(char::is_control), "无效的程序路径");
    let mut hooks = json!({});
    if name == "claude" {
        // Claude supports direct argv execution, independent of Git Bash.
        for &(event, _) in agent.events {
            hooks[event] = json!([{"hooks":[{"type":"command", "command":exe,
                "args":["cli","agent-hook",name], "timeout":2}]}]);
        }
        return Ok(serde_json::to_string_pretty(&json!({"hooks":hooks}))?);
    }
    let program = if !windows {
        format!("'{}'", exe.replace('\'', "'\\''"))
    } else if name == "kimi" {
        // Kimi uses the Windows system shell (cmd.exe).
        ensure!(!exe.contains(['%', '!', '"']), "路径中有 CMD 特殊字符");
        format!("\"{exe}\"")
    } else {
        // Gemini and the default Codex Windows shell use PowerShell.
        format!("& '{}'", exe.replace('\'', "''"))
    };
    let command = format!("{program} cli agent-hook {name}");
    if name == "kimi" {
        let command = serde_json::to_string(&command)?;
        return Ok(agent
            .events
            .iter()
            .map(|(event, _)| {
                format!("[[hooks]]\nevent = \"{event}\"\ncommand = {command}\ntimeout = 2\n")
            })
            .collect::<Vec<_>>()
            .join("\n"));
    }
    let timeout = if name == "gemini" { 2000 } else { 2 };
    for &(event, _) in agent.events {
        hooks[event] =
            json!([{"hooks":[{"type":"command", "command":command, "timeout":timeout}]}]);
    }
    Ok(serde_json::to_string_pretty(&json!({"hooks":hooks}))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(name: &str, event: Value) -> Option<&'static str> {
        agent(name)?.state(&read_event(event.to_string().as_bytes())?)
    }

    #[test]
    fn turn_events_are_provider_specific() {
        for name in ["claude", "gemini", "codex", "kimi"] {
            let check = |event| state(name, json!({"hook_event_name":event}));
            assert_eq!(check("SessionStart"), Some("idle"));
            assert_eq!(check("SessionEnd"), Some("clear"));
            assert_eq!(check("SubagentStop"), None);
            assert_eq!(check("Notification"), None);
            if name == "gemini" {
                assert_eq!(check("BeforeAgent"), Some("working"));
                assert_eq!(check("AfterTool"), Some("working"));
                assert_eq!(check("AfterAgent"), Some("done"));
                assert_eq!(check("Stop"), None);
                assert_eq!(check("Interrupt"), None);
            } else {
                assert_eq!(check("UserPromptSubmit"), Some("working"));
                assert_eq!(check("PermissionRequest"), Some("blocked"));
                assert_eq!(
                    check(if name == "kimi" {
                        "PermissionResult"
                    } else {
                        "PostToolUse"
                    }),
                    Some("working")
                );
                assert_eq!(check("Interrupt"), Some("idle"));
                assert_eq!(check("Stop"), Some("done"));
                assert_eq!(check("StopFailure"), (name != "codex").then_some("error"));
            }
        }
        assert_eq!(
            state(
                "kimi",
                json!({"hook_event_name":"TurnStarted","agent_id":"main"})
            ),
            Some("working")
        );
        assert_eq!(
            state("claude", json!({"hook_event_name":"PostToolUseFailure"})),
            Some("working")
        );
        assert_eq!(
            state(
                "claude",
                json!({"hook_event_name":"PostToolUseFailure","is_interrupt":true})
            ),
            None
        );
    }

    #[test]
    fn child_agents_compaction_and_unrelated_alerts_do_not_change_the_main_turn() {
        for name in ["claude", "gemini", "codex", "kimi"] {
            assert_eq!(
                state(
                    name,
                    json!({"hook_event_name":"SessionStart","source":"compact"})
                ),
                None
            );
            assert_eq!(
                state(
                    name,
                    json!({"hook_event_name":"Notification","notification_type":"idle_prompt"})
                ),
                None
            );
            assert_eq!(
                state(
                    name,
                    json!({"hook_event_name":"Stop","agent_id":"worker-1"})
                ),
                None
            );
        }
        assert_eq!(
            state(
                "claude",
                json!({"hook_event_name":"Stop","agent_type":"review"})
            ),
            Some("done")
        );
        assert_eq!(
            state("kimi", json!({"hook_event_name":"Stop","agent_id":"main"})),
            Some("done")
        );
        assert_eq!(
            state(
                "gemini",
                json!({"hook_event_name":"Notification","notification_type":"ToolPermission"})
            ),
            Some("blocked")
        );
        assert_eq!(
            state(
                "claude",
                json!({"hook_event_name":"Notification","notification_type":"permission_prompt"})
            ),
            Some("blocked")
        );
    }

    #[test]
    fn accepts_only_bounded_events_and_local_terminal_targets() {
        assert!(read_event(&b"{bad"[..]).is_none());
        assert!(read_event(&b"{}"[..]).is_none());
        let oversized = format!(
            r#"{{"hook_event_name":"Stop","data":"{}"}}"#,
            "x".repeat(1024 * 1024)
        );
        assert!(read_event(oversized.as_bytes()).is_none());
        for tid in ["", "..", "t-1/status", "?profile", "x%2Fy", "abc#"] {
            assert!(target(tid, "1", "80").is_none());
        }
        assert!(target("t-1", "0", "80").is_none());
        assert!(target("t-1", "1", "0").is_none());
        assert!(target("t-1", "1", "65536").is_none());
        assert_eq!(
            target("t-a_1", "42", "18791"),
            Some((
                "http://127.0.0.1:18791/api/terminals/t-a_1/agent-state".into(),
                42
            ))
        );
    }

    #[test]
    fn config_quotes_paths_and_uses_provider_timeout_units() {
        let path = r"C:\Tools & Apps\O'Brien\cmux-win.exe";
        for name in ["claude", "codex", "gemini"] {
            let config: Value =
                serde_json::from_str(&config_for(name, path, true).unwrap()).unwrap();
            let handler = &config["hooks"]["SessionStart"][0]["hooks"][0];
            assert_eq!(handler["timeout"], if name == "gemini" { 2000 } else { 2 });
            if name == "claude" {
                assert_eq!(handler["command"], path);
                assert_eq!(handler["args"], json!(["cli", "agent-hook", "claude"]));
            } else {
                assert_eq!(
                    handler["command"],
                    format!(r"& 'C:\Tools & Apps\O''Brien\cmux-win.exe' cli agent-hook {name}")
                );
            }
        }
        let kimi = config_for("kimi", path, true).unwrap();
        assert!(kimi.contains("[[hooks]]\nevent = \"PermissionResult\""));
        assert!(kimi.contains(
            r#"command = "\"C:\\Tools & Apps\\O'Brien\\cmux-win.exe\" cli agent-hook kimi""#
        ));
        assert!(config_for("kimi", r"C:\%temp%\exe", true).is_err());
        assert!(
            config_for("codex", "/bin/it's here", false)
                .unwrap()
                .contains(r"'/bin/it'\\''s here' cli agent-hook codex")
        );
        assert!(config_for("unknown", path, true).is_err());
    }
}
