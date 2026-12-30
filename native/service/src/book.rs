//! Workspace layout changes and PTY publication are serialized. No command
//! arguments belonging to an agent launch are ever persisted in the snapshot.
use super::*;
mod templates;
use crate::{api::App, terminal::Term};
use serde_json::Map;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub struct Book {
    pub ws: Vec<Value>,
    pub terms: HashMap<String, Term>,
    workspace_commands: HashMap<String, String>,
    active: Option<String>,
    notes: Vec<Value>,
}
fn leaf(tid: &str) -> Value {
    json!({"type":"leaf","id":id("p"),"tabs":[tid],"active":0})
}
fn split(a: Value, b: Value, dir: &str, ratio: f64) -> Value {
    if a.is_null() {
        return b;
    }
    if b.is_null() {
        return a;
    }
    json!({"type":"split","id":id("s"),"dir":if matches!(dir,"col"|"down"|"v"){"col"}else{"row"},"ratio":ratio.clamp(0.1,0.9),"a":a,"b":b})
}
fn first(node: &Value) -> &Value {
    if node["type"] == "split" {
        first(&node["a"])
    } else {
        node
    }
}
fn contains(n: &Value, k: &str) -> bool {
    n["id"] == k || (n["type"] == "split" && (contains(&n["a"], k) || contains(&n["b"], k)))
}
fn find<'a>(node: &'a mut Value, key: &str, kind: &str) -> Option<&'a mut Value> {
    if node["type"] == kind && node["id"] == key {
        return Some(node);
    }
    if node["type"] != "split" {
        return None;
    }
    let obj = node.as_object_mut()?;
    if contains(&obj["a"], key) {
        find(obj.get_mut("a")?, key, kind)
    } else {
        find(obj.get_mut("b")?, key, kind)
    }
}
fn keep(node: &mut Value, test: &mut impl FnMut(&str) -> bool) {
    if node["type"] == "split" {
        keep(&mut node["a"], test);
        keep(&mut node["b"], test);
        if node["a"].is_null() {
            *node = node["b"].take()
        } else if node["b"].is_null() {
            *node = node["a"].take()
        }
    } else if node["type"] == "leaf" {
        let active = node["active"].as_u64().unwrap_or(0) as usize;
        let Some(tabs) = node["tabs"].as_array_mut() else {
            *node = Value::Null;
            return;
        };
        let selected = tabs.get(active).cloned().unwrap_or_default();
        let mut left = 0;
        let mut index = 0;
        tabs.retain(|tid| {
            let retain = tid.as_str().is_some_and(&mut *test);
            if retain && index < active {
                left += 1;
            }
            index += 1;
            retain
        });
        if tabs.is_empty() {
            *node = Value::Null;
        } else {
            // After removal, the first surviving tab to the right follows the
            // surviving tabs on the left. At the end, select the last tab.
            let pos = tabs
                .iter()
                .position(|id| id == &selected)
                .unwrap_or_else(|| left.min(tabs.len() - 1));
            node["active"] = json!(pos);
        }
    }
}
fn add(node: &mut Value, pid: &str, tid: &str, dir: Option<&str>) -> Result<()> {
    if node.is_null() {
        *node = leaf(tid);
        return Ok(());
    }
    let pane = if pid.is_empty() {
        s(first(node), "id").to_string()
    } else {
        pid.into()
    };
    let t = find(node, &pane, "leaf").context("面板不存在")?;
    if let Some(d) = dir {
        *t = split(t.take(), leaf(tid), d, 0.5);
    } else {
        let tabs = t["tabs"].as_array_mut().context("面板数据不完整")?;
        tabs.push(json!(tid));
        t["active"] = json!(tabs.len() - 1);
    }
    Ok(())
}
impl Book {
    pub fn snapshot(&self) -> Value {
        let terms: Map<_, _> = self
            .terms
            .iter()
            .map(|(tid, t)| (tid.clone(), t.meta()))
            .collect();
        let mut workspaces = self.ws.clone();
        for w in &mut workspaces {
            if self.workspace_commands.contains_key(s(w, "id")) {
                w["has_saved_command"] = json!(true);
            }
        }
        let mut view =
            json!({"active_workspace":self.active,"terminals":terms,"notifications":self.notes});
        view["workspaces"] = Value::Array(workspaces);
        view
    }
    pub fn save(&mut self, app: &App) -> bool {
        let persist = app.remote.config()["restore_history"] == true;
        let mut terms = Map::new();
        for (tid, t) in &mut self.terms {
            t.sync_remote(app);
            let mut record = json!({"spec":t.spec,"created_at":t.created,"workspace_id":t.wid});
            t.save_recovery(&mut record);
            if !t.tab_name.is_empty() {
                record["tab_name"] = json!(t.tab_name);
            }
            if persist {
                if t.dirty {
                    t.encrypted = history::encode(&t.buffer.snapshot(history::RAW_LIMIT).concat());
                    t.dirty = false;
                }
                if let Some(body) = &t.encrypted {
                    record["history"] = json!(body);
                }
            } else {
                t.encrypted = None;
                t.dirty = t.buffer.len() != 0;
            }
            terms.insert(tid.clone(), record);
        }
        let snapshot = json!({"active_workspace":self.active,"workspaces":self.ws,"terminals":terms,
            "workspace_commands":self.workspace_commands,"notifications":self.notes});
        if let Err(e) = history::save(&app.paths.data.join("state.json"), snapshot) {
            eprintln!("无法保存工作区: {e}");
            return false;
        }
        true
    }
    pub fn changed(&mut self, app: &App) -> bool {
        let saved = self.save(app);
        app.emit(json!({"type":"state","state":self.snapshot()}));
        saved
    }
    pub async fn restore(&mut self, app: &App) {
        let config = app.remote.config();
        if config["restore_sessions"] == false {
            return;
        }
        let history = config["restore_history"] == true;
        let (mut v, mut note) = history::read(&app.paths.data.join("state.json"), history);
        self.ws = serde_json::from_value(v["workspaces"].take()).unwrap_or_default();
        self.notes = serde_json::from_value(v["notifications"].take()).unwrap_or_default();
        self.notes
            .retain(|n| n["id"].is_string() && n["title"].is_string());
        let mut seen = HashSet::new();
        for w in &mut self.ws {
            let wid = s(w, "id").to_string();
            if let Some(command) = v["workspace_commands"][&wid].as_str() {
                self.workspace_commands.insert(wid.clone(), command.into());
            }
            let mut ids = vec![];
            keep(&mut w["layout"], &mut |tid| {
                let spec = &v["terminals"][tid]["spec"];
                if spec["kind"].is_string() && seen.insert(tid.to_string()) {
                    ids.push(tid.to_string());
                    true
                } else {
                    false
                }
            });
            for tid in ids {
                let rec = &mut v["terminals"][&tid];
                let mut spec = rec["spec"].take();
                if let Some(obj) = spec.as_object_mut() {
                    obj.retain(|k, _| !k.starts_with('_'));
                }
                let kind = s(&spec, "kind").to_string();
                if matches!(kind.as_str(), "ssh" | "codex") && spec["profile_id"].is_null() {
                    spec["profile_id"] = json!("default");
                }
                let mut t = Term::new(&wid, spec, app.remote.buffer_limit());
                t.tid = tid.clone();
                t.tab_name = terminal::tab_name(s(rec, "tab_name"));
                t.load_recovery(&rec["recovery"]);
                t.created = rec["created_at"].as_f64().unwrap_or_else(now);
                if history && let Some(body) = rec["history"].as_str() {
                    if let Some(bytes) = history::decode(body) {
                        t.buffer.push(&bytes);
                        t.restored_output = Some(body.into());
                        t.encrypted = Some(body.into());
                    } else if !note.contains("历史") {
                        note.push_str("部分历史不可用。")
                    }
                }
                // Jupyter credentials are session-only and a restarted server
                // may have assigned this terminal name to another shell.
                if matches!(kind.as_str(), "ssh" | "codex")
                    && let Err(e) = t.start(app, None, true).await
                {
                    t.state = "failed".into();
                    t.detail = e.to_string();
                }
                self.terms.insert(tid, t);
            }
        }
        self.active = self
            .ws
            .iter()
            .find(|w| w["id"] == v["active_workspace"])
            .or_else(|| self.ws.first())
            .map(|w| s(w, "id").to_owned());
        app.remote.set_recovered(&note);
    }
    pub fn notify_all(&mut self, app: &App, notes: Vec<Value>) {
        if !notes.is_empty() {
            for note in notes {
                self.notify(app, &note);
            }
            self.save(app);
        }
    }
    pub fn notify(&mut self, app: &App, d: &Value) -> Value {
        let term = self.terms.get(s(d, "terminal_id"));
        let wid = term.map(|t| t.wid.as_str()).or(self.active.as_deref());
        let w = self.ws.iter().find(|w| w["id"].as_str() == wid);
        let n = json!({"id":id("n"),"ts":now(),"terminal_id":term.map(|t|&t.tid),"workspace_id":wid,"workspace_name":w.map_or("",|w|s(w,"name")),
 "state":d["state"].as_str().unwrap_or("notify"),"program":d["program"],"title":d["title"].as_str().filter(|v|!v.is_empty()).unwrap_or("通知"),"detail":d["message"].as_str().or(d["body"].as_str()).unwrap_or("")});
        self.notes.push(n.clone());
        if self.notes.len() > 80 {
            self.notes.drain(..self.notes.len() - 80);
        }
        app.emit(json!({"type":"notify","notification":n}));
        n
    }
    fn discard(&mut self, app: &App, tid: &str) {
        if let Some(mut t) = self.terms.remove(tid) {
            t.stop();
            app.remote.unregister(tid);
        }
    }
    fn remove(&mut self, app: &App, wid: &str) {
        let ids: Vec<_> = self
            .terms
            .values()
            .filter(|t| t.wid == wid)
            .map(|t| t.tid.clone())
            .collect();
        for tid in ids {
            self.discard(app, &tid);
        }
        self.ws.retain(|w| w["id"] != wid);
        self.workspace_commands.remove(wid);
        if self.active.as_deref() == Some(wid) {
            self.active = self.ws.first().map(|w| s(w, "id").into());
        }
    }
    fn index(&self, wid: &str) -> Result<usize> {
        self.ws
            .iter()
            .position(|w| w["id"] == wid)
            .context("工作区不存在")
    }
    pub async fn route(
        &mut self,
        app: &App,
        method: &str,
        parts: &[&str],
        mut body: Value,
    ) -> Result<Value> {
        let ok = json!({"ok":true});
        let mut ret = match (method, parts) {
            ("GET", ["state"]) => return Ok(self.snapshot()),
            ("POST", ["terminals", tid, "agent-state"]) => {
                let term = self.terms.get_mut(*tid).context("终端不存在")?;
                let mut notes = vec![];
                if term.hook(&body, &mut notes)? {
                    app.emit(json!({"type":"terminal","terminal":term.meta()}));
                    self.notify_all(app, notes);
                }
                return Ok(ok);
            }
            ("GET", ["terminals", tid, "restored-output"]) => {
                let term = self.terms.get(*tid).context("终端不存在")?;
                let text = term
                    .restored_output
                    .as_deref()
                    .and_then(history::decode)
                    .context("没有可查看的上次输出")?;
                return Ok(json!({"text":String::from_utf8(text)?}));
            }
            ("GET", ["custom-command", shell]) => {
                return Ok(json!({"command":history::last_command(&app.paths.data, shell)?}));
            }
            ("DELETE", ["custom-command", shell]) => {
                history::forget_command(&app.paths.data, shell)?;
                return Ok(ok);
            }
            ("GET", ["workspaces", wid, "custom-command"]) => {
                self.index(wid)?;
                return match self.workspace_commands.get(*wid) {
                    Some(command) => history::decode_launcher(command),
                    None => Ok(json!({"command":""})),
                };
            }
            ("DELETE", ["workspaces", wid, "custom-command"]) => {
                self.index(wid)?;
                if let Some(previous) = self.workspace_commands.remove(*wid) {
                    if !self.save(app) {
                        self.workspace_commands.insert(wid.to_string(), previous);
                        bail!("无法保存工作区");
                    }
                    app.emit(json!({"type":"state","state":self.snapshot()}));
                }
                return Ok(ok);
            }
            (_, ["templates", rest @ ..]) => {
                return self.template_request(app, method, rest, &body);
            }
            ("POST", ["notify"]) => {
                let notice = self.notify(app, &body);
                self.save(app);
                return Ok(json!({"ok":true,"notification":notice}));
            }
            ("POST", ["notifications", "clear"] | ["workspaces", _, "clear_notifications"]) => {
                self.notes.clear();
                self.save(app);
                app.emit(json!({"type":"notifications","notifications":[]}));
                return Ok(ok);
            }
            ("POST", ["workspaces", "from-template"]) => self.instantiate(app, &body).await?,
            ("POST", ["workspaces"] | ["workspaces", _, "terminals" | "split"]) => {
                if body["kind"].is_null() {
                    body["kind"] = json!("codex");
                }
                let spec = app.remote.spec(&body)?;
                let wid = parts
                    .get(1)
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| id("w"));
                let mut t = Term::new(&wid, spec, app.remote.buffer_limit());
                t.initial_grid(&body["grid"])?;
                let mut w = if parts.len() > 1 {
                    self.ws[self.index(&wid)?].clone()
                } else {
                    json!({"id":wid,"name":t.spec["title"],"created_at":now(),"layout":null})
                };
                add(
                    &mut w["layout"],
                    s(&body, "pane_id"),
                    &t.tid,
                    (parts.last() == Some(&"split")).then_some(s(&body, "dir")),
                )?;
                if let Err(e) = t.start(app, None, false).await {
                    app.remote.unregister(&t.tid);
                    return Err(e);
                }
                let mut ret = json!({"workspace":w,"terminal":t.meta()});
                if t.spec["kind"] == "custom"
                    && let Some(remember) = body["remember_command"].as_bool()
                {
                    // Only replace a launcher after a successful start. Storage
                    // failure must never prompt the caller to execute twice.
                    self.workspace_commands.remove(&wid);
                    if remember {
                        let saved = history::encode_launcher(&t.spec).and_then(|command| {
                            self.workspace_commands.insert(wid.clone(), command);
                            history::remember_command(
                                &app.paths.data,
                                s(&t.spec, "shell_profile"),
                                s(&t.spec, "command"),
                            )
                        });
                        ret["command_saved"] = json!(saved.is_ok());
                    }
                }
                if parts.len() > 1 {
                    let i = self.index(&wid)?;
                    self.ws[i] = w;
                } else {
                    self.ws.push(w);
                    self.active = Some(wid);
                }
                self.terms.insert(t.tid.clone(), t);
                ret
            }
            ("POST", ["workspaces", wid, action]) => {
                let i = self.index(wid)?;
                let w = &mut self.ws[i];
                match *action {
                    "rename" => {
                        let title = s(&body, "name").trim();
                        if !title.is_empty() {
                            w["name"] = json!(title.chars().take(80).collect::<String>());
                        }
                        json!({"workspace":w})
                    }
                    "ratio" => {
                        let split = find(&mut w["layout"], s(&body, "split_id"), "split")
                            .context("分屏不存在")?;
                        split["ratio"] =
                            json!(body["ratio"].as_f64().unwrap_or(0.5).clamp(0.1, 0.9));
                        ok
                    }
                    "active_tab" => {
                        let pane = find(&mut w["layout"], s(&body, "pane_id"), "leaf")
                            .context("面板不存在")?;
                        let pos = pane["tabs"]
                            .as_array()
                            .and_then(|ids| ids.iter().position(|x| x == &body["terminal_id"]))
                            .context("标签不存在")?;
                        pane["active"] = json!(pos);
                        ok
                    }
                    "activate" => {
                        self.active = Some(wid.to_string());
                        self.save(app);
                        app.emit(json!({"type":"active_workspace","id":wid}));
                        return Ok(ok);
                    }
                    _ => bail!("未知操作"),
                }
            }
            ("DELETE", ["workspaces", wid]) => {
                self.remove(app, wid);
                ok
            }
            ("DELETE", ["workspaces", wid, "panes", pid] | ["workspaces", wid, "tabs", pid, _]) => {
                let i = self.index(wid)?;
                let layout = &mut self.ws[i]["layout"];
                let pane = find(layout, pid, "leaf").context("面板不存在")?;
                let ids = pane["tabs"]
                    .as_array()
                    .context("标签不存在")?
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|id| parts.get(4).is_none_or(|v| v == id))
                    .map(str::to_string)
                    .collect::<HashSet<_>>();
                keep(layout, &mut |tid| !ids.contains(tid));
                for tid in ids {
                    self.discard(app, &tid)
                }
                ok
            }
            ("POST", ["terminals", tid, "rename"]) => {
                let name = terminal::tab_name(body["name"].as_str().context("请输入标签名称")?);
                let t = self.terms.get_mut(*tid).context("终端不存在")?;
                let previous = std::mem::replace(&mut t.tab_name, name);
                if !self.save(app) {
                    self.terms.get_mut(*tid).unwrap().tab_name = previous;
                    bail!("无法保存标签名称");
                }
                // A label change must not remount the pane or steal keyboard focus.
                let terminal = self.terms[*tid].meta();
                app.emit(json!({"type":"terminal","terminal":terminal}));
                return Ok(json!({"terminal":terminal}));
            }
            ("POST", ["terminals", tid, op @ ("start" | "restart")]) => {
                let t = self.terms.get_mut(*tid).context("终端不存在")?;
                ensure!(t.spec["kind"] != "task", "请从任务面板确认启动");
                ensure!(
                    t.spec["kind"] != "jupyter" || t.state != "restoring",
                    "Jupyter 正在连接"
                );
                ensure!(
                    t.spec["kind"] != "custom" || !t.alive(),
                    "终端状态已改变，请刷新后重试"
                );
                ensure!(
                    (!t.alive() && matches!(t.state.as_str(), "paused" | "failed"))
                        == (*op == "start"),
                    "终端状态已改变，请刷新后重试"
                );
                ensure!(
                    body["mode"].is_null() || body["mode"].is_string(),
                    "无效的恢复方式"
                );
                let mode = s(&body, "mode");
                ensure!(*op == "start" || mode.is_empty(), "仅暂停的终端可以恢复");
                let launch = if *op == "start" {
                    t.recovery_launch(mode)?
                } else {
                    t.spec.clone()
                };
                t.initial_grid(&body["grid"])?;
                t.sync_remote(app);
                t.stop();
                if let Err(e) = t.launch(app, None, true, launch).await {
                    t.state = "failed".into();
                    t.detail = e.to_string();
                    self.changed(app);
                    return Err(e);
                }
                json!({"terminal":t.meta()})
            }
            _ => bail!("未知操作"),
        };
        if !self.changed(app) && ret["command_saved"] == true {
            ret["command_saved"] = json!(false);
        }
        Ok(ret)
    }
    pub async fn task(&mut self, app: &App, op: &str, data: &Value) -> Result<Value> {
        let task = &data["task"];
        let key = s(task, "id");
        let wid = s(task, "workspace_id");
        ensure!(!key.is_empty(), "缺少任务编号");
        let owned = |t: &Term| t.wid == wid && t.spec["kind"] == "task" && t.spec["task_id"] == key;
        if matches!(op, "stop" | "finish") {
            if op == "finish" {
                if let Ok(i) = self.index(wid) {
                    ensure!(
                        self.ws[i]["task_id"] == key
                            && self
                                .terms
                                .values()
                                .filter(|t| t.wid == wid)
                                .all(|t| owned(t) && !t.alive()),
                        "工作区还有其他终端"
                    );
                    self.remove(app, wid);
                }
            } else {
                for t in self.terms.values_mut().filter(|t| owned(t)) {
                    t.stop();
                }
            }
            self.changed(app);
            return Ok(json!({"ok":true}));
        }
        let service = data["service"] == true;
        let role = if service { "service" } else { "agent" };
        let old = s(task, if service { "service_id" } else { "terminal_id" });
        let i = if let Ok(i) = self.index(wid) {
            ensure!(self.ws[i]["task_id"] == key, "工作区不匹配");
            i
        } else {
            self.ws.push(json!({"id":id("w"),"name":task["title"],"task_id":key,"created_at":now(),"layout":null}));
            self.ws.len() - 1
        };
        let workspace = &mut self.ws[i];
        let tid = if self
            .terms
            .get(old)
            .is_some_and(|t| owned(t) && t.spec["role"] == role)
        {
            old.into()
        } else {
            let t = Term::new(
                s(workspace, "id"),
                json!({"kind":"task","task_id":key,"role":role,
 "title":format!("{} · {}",s(data,"label"),task["port"]),"subtitle":task["path"],"local_cwd":task["path"],"env_port":task["port"]}),
                app.remote.buffer_limit(),
            );
            let tid = t.tid.clone();
            add(&mut workspace["layout"], "", &tid, None)?;
            self.terms.insert(tid.clone(), t);
            tid
        };
        let term = self.terms.get_mut(&tid).unwrap();
        if op == "launch" {
            ensure!(!term.alive(), "终端已在运行");
            let args: Vec<String> = serde_json::from_value(data["argv"].clone())?;
            term.spec["local_cwd"] = task["path"].clone();
            term.spec["env_port"] = task["port"].clone();
            if let Err(e) = term.start(app, Some(args), false).await {
                term.state = "failed".into();
                term.detail = e.to_string();
                self.changed(app);
                return Err(e);
            }
        }
        let response = json!({"terminal_id":tid,"workspace_id":workspace["id"]});
        self.changed(app);
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filtering_tabs_keeps_selection_or_uses_next_then_previous_tab() {
        for (active, removed, selected) in [
            (1, &["a"][..], "b"),
            (1, &["c"][..], "b"),
            (1, &["b"][..], "c"),
            (3, &["d"][..], "c"),
            (2, &["a", "b"][..], "c"),
            (1, &["a", "b"][..], "c"),
        ] {
            let mut pane = json!({"type":"leaf","tabs":["a","b","c","d"],"active":active});
            keep(&mut pane, &mut |id| !removed.contains(&id));
            let index = pane["active"].as_u64().unwrap() as usize;
            assert_eq!(pane["tabs"][index], selected, "{active} {removed:?}");
        }
        let mut pane = json!({"type":"leaf","tabs":["a","b","a","c"],"active":2});
        let mut seen = HashSet::new();
        keep(&mut pane, &mut |id| seen.insert(id.to_string()));
        assert_eq!(pane["active"], 0);
    }

    #[test]
    fn layout_lifecycle() {
        let mut n = leaf("t1");
        let first = s(&n, "id").to_string();
        add(&mut n, &first, "t2", None).unwrap();
        assert_eq!(n["active"], 1);
        add(&mut n, &first, "t3", Some("down")).unwrap();
        assert_eq!(n["dir"], "col");
        keep(&mut n, &mut |tid| tid == "t1");
        assert_eq!(n["id"], first);
        assert_eq!(n["active"], 0);
        assert_eq!(n["tabs"], json!(["t1"]));
    }
}
