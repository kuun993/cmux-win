//! Workspace layout changes and PTY publication are serialized. No command
//! arguments belonging to an agent launch are ever persisted in the snapshot.
use super::*;
use crate::{api::App, terminal::Term};
use serde_json::Map;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub struct Book {
    pub ws: Vec<Value>,
    pub terms: HashMap<String, Term>,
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
fn templates(app: &App) -> Result<Vec<Value>> {
    let path = app.paths.data.join("templates.json");
    let mut v = if path.exists() {
        read_json(path)?
    } else {
        serde_json::from_str(include_str!("../../../templates.json"))?
    };
    if v.is_object() {
        v = v["templates"].take();
    }
    v.as_array().cloned().context("模板记录损坏")
}
fn plan(
    node: &Value,
    wid: &str,
    profile: &Value,
    cwd: &str,
    pending: &mut Vec<Term>,
    app: &App,
) -> Result<Value> {
    if node["type"] == "split" {
        let a = plan(&node["a"], wid, profile, cwd, pending, app)?;
        let b = plan(&node["b"], wid, profile, cwd, pending, app)?;
        return Ok(split(
            a,
            b,
            s(node, "dir"),
            node["ratio"].as_f64().unwrap_or(0.5),
        ));
    }
    let mut tabs = vec![];
    for item in node["tabs"].as_array().context("模板缺少标签")? {
        ensure!(item.is_object() && pending.len() < 128, "无效的模板标签");
        let mut v = item.clone();
        if v["kind"].is_null() {
            v["kind"] = json!("codex");
        }
        if v["profile_id"].is_null() {
            v["profile_id"] = profile.clone();
        }
        for k in ["remote_cwd", "command", "title"] {
            if let Some(text) = v[k].as_str() {
                v[k] = json!(text.replace("{remote_cwd}", cwd));
            }
        }
        let t = Term::new(wid, app.remote.spec(&v)?);
        tabs.push(t.tid.clone());
        pending.push(t);
    }
    if tabs.is_empty() {
        return Ok(Value::Null);
    }
    Ok(
        json!({"type":"leaf","id":id("p"),"tabs":tabs,"active":node["active"].as_u64().unwrap_or(0).min(tabs.len()as u64-1)}),
    )
}
impl Book {
    pub fn snapshot(&self) -> Value {
        let terms: Map<_, _> = self
            .terms
            .iter()
            .map(|(tid, t)| (tid.clone(), t.meta()))
            .collect();
        json!({"active_workspace":self.active,"workspaces":self.ws,"terminals":terms,"notifications":self.notes})
    }
    pub fn save(&mut self, app: &App) {
        let persist = app.remote.config()["restore_history"] == true;
        let mut terms = Map::new();
        for (tid, t) in &mut self.terms {
            t.sync_remote(app);
            let mut record = json!({"spec":t.spec,"created_at":t.created,"workspace_id":t.wid});
            if persist {
                if t.dirty {
                    t.encrypted = history::encode(&t.buffer);
                    t.dirty = false;
                }
                if let Some(body) = &t.encrypted {
                    record["history"] = json!(body);
                }
            } else {
                t.encrypted = None;
                t.dirty = !t.buffer.is_empty();
            }
            terms.insert(tid.clone(), record);
        }
        let snapshot = json!({"active_workspace":self.active,"workspaces":self.ws,"terminals":terms,"notifications":self.notes});
        if let Err(e) = history::save(&app.paths.data.join("state.json"), snapshot) {
            eprintln!("无法保存工作区: {e}");
        }
    }
    pub fn changed(&mut self, app: &App) {
        self.save(app);
        app.emit(json!({"type":"state","state":self.snapshot()}));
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
                let mut t = Term::new(&wid, spec);
                t.tid = tid.clone();
                t.created = rec["created_at"].as_f64().unwrap_or_else(now);
                if history && let Some(body) = rec["history"].as_str() {
                    if let Some(bytes) = history::decode(body) {
                        t.buffer = bytes;
                        t.encrypted = Some(body.into());
                    } else if !note.contains("历史") {
                        note.push_str("部分历史不可用。")
                    }
                }
                if !matches!(kind.as_str(), "custom" | "task")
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
    pub fn notify(&mut self, app: &App, d: &Value) -> Value {
        let term = self.terms.get(s(d, "terminal_id"));
        let wid = term.map(|t| t.wid.as_str()).or(self.active.as_deref());
        let w = self.ws.iter().find(|w| w["id"].as_str() == wid);
        let n = json!({"id":id("n"),"ts":now(),"terminal_id":term.map(|t|&t.tid),"workspace_id":wid,"workspace_name":w.map_or("",|w|s(w,"name")),
 "state":d["state"].as_str().unwrap_or("notify"),"title":d["title"].as_str().filter(|v|!v.is_empty()).unwrap_or("通知"),"detail":d["message"].as_str().or(d["body"].as_str()).unwrap_or("")});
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
        if self.active.as_deref() == Some(wid) {
            self.active = self.ws.first().map(|w| s(w, "id").into());
        }
    }
    fn template(&self, node: &Value) -> Value {
        if node["type"] == "split" {
            let mut t = split(
                self.template(&node["a"]),
                self.template(&node["b"]),
                s(node, "dir"),
                node["ratio"].as_f64().unwrap_or(0.5),
            );
            if let Some(obj) = t.as_object_mut() {
                obj.remove("id");
            }
            return t;
        }
        let mut tabs = vec![];
        if let Some(ids) = node["tabs"].as_array() {
            for tid in ids {
                if let Some(t) = tid.as_str().and_then(|v| self.terms.get(v))
                    && t.spec["kind"] != "task"
                {
                    let mut item = t.spec.clone();
                    item.as_object_mut().unwrap().retain(|k, _| {
                        matches!(
                            k.as_str(),
                            "kind"
                                | "title"
                                | "command"
                                | "shell_profile"
                                | "local_cwd"
                                | "wsl_distro"
                                | "profile_id"
                                | "remote_cwd"
                        )
                    });
                    tabs.push(item);
                }
            }
        }
        if tabs.is_empty() {
            return Value::Null;
        }
        json!({"type":"leaf","tabs":tabs,"active":node["active"].as_u64().unwrap_or(0).min(tabs.len()as u64-1)})
    }
    fn index(&self, wid: &str) -> Result<usize> {
        self.ws
            .iter()
            .position(|w| w["id"] == wid)
            .context("工作区不存在")
    }
    async fn instantiate(&mut self, app: &App, d: &Value) -> Result<Value> {
        let tpl = templates(app)?
            .into_iter()
            .find(|t| t["id"] == d["id"])
            .context("模板不存在")?;
        let cfg = app.remote.config();
        let pid = if d["profile_id"].is_string() {
            &d["profile_id"]
        } else {
            &cfg["active_profile"]
        };
        let profiles = app.remote.profiles();
        let profile = profiles
            .as_array()
            .and_then(|a| a.iter().find(|p| p["id"] == *pid))
            .context("服务器不存在")?;
        let cwd = d["remote_cwd"]
            .as_str()
            .filter(|v| !v.is_empty())
            .unwrap_or(s(profile, "default_remote_cwd"));
        let wid = id("w");
        let mut pending = vec![];
        let layout = plan(&tpl["layout"], &wid, pid, cwd, &mut pending, app)?;
        ensure!(!pending.is_empty(), "模板没有终端");
        for t in &mut pending {
            if let Err(e) = t.start(app, None, false).await {
                for t in &mut pending {
                    t.stop();
                    app.remote.unregister(&t.tid);
                }
                return Err(e);
            }
        }
        for t in pending {
            self.terms.insert(t.tid.clone(), t);
        }
        let pane = first(&layout);
        let tid = pane["tabs"][pane["active"].as_u64().unwrap_or(0) as usize].clone();
        let ws = json!({"id":wid,"name":s(&tpl,"name").replace("{remote_cwd}",cwd),"created_at":now(),"layout":layout});
        self.ws.push(ws.clone());
        self.active = Some(wid);
        Ok(json!({"workspace":ws,"terminal_id":tid}))
    }

    pub async fn route(
        &mut self,
        app: &App,
        method: &str,
        parts: &[&str],
        mut body: Value,
    ) -> Result<Value> {
        let ok = json!({"ok":true});
        let ret = match (method, parts) {
            ("GET", ["state"]) => return Ok(self.snapshot()),
            ("GET", ["templates"]) => {
                return Ok(
                    json!({"templates":templates(app)?,"file":app.paths.data.join("templates.json")}),
                );
            }
            ("POST", ["templates", "from-workspace"]) => {
                let w = &self.ws[self.index(s(&body, "workspace_id"))?];
                let layout = self.template(&w["layout"]);
                ensure!(!layout.is_null(), "当前工作区没有终端");
                let title = body["name"]
                    .as_str()
                    .filter(|t| !t.trim().is_empty())
                    .unwrap_or(s(w, "name"))
                    .trim()
                    .chars()
                    .take(80)
                    .collect::<String>();
                let tpl = json!({"id":id("tpl"),"name":title,"icon":"zap","description":s(&body,"description").chars().take(200).collect::<String>(),"layout":layout});
                let mut all = templates(app)?;
                all.push(tpl.clone());
                let mut result = json!({"templates":all});
                atomic(
                    &app.paths.data.join("templates.json"),
                    &serde_json::to_vec_pretty(&result)?,
                )?;
                result["template"] = tpl;
                return Ok(result);
            }
            ("DELETE", ["templates", key]) => {
                let mut all = templates(app)?;
                all.retain(|v| v["id"] != *key);
                let mut result = json!({"templates":all});
                atomic(
                    &app.paths.data.join("templates.json"),
                    &serde_json::to_vec_pretty(&result)?,
                )?;
                result["ok"] = json!(true);
                return Ok(result);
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
                let mut t = Term::new(&wid, spec);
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
                let ret = json!({"workspace":w,"terminal":t.meta()});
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
            ("POST", ["terminals", tid, op @ ("start" | "restart")]) => {
                let t = self.terms.get_mut(*tid).context("终端不存在")?;
                ensure!(t.spec["kind"] != "task", "请从任务面板确认启动");
                ensure!(
                    (!t.alive() && matches!(t.state.as_str(), "paused" | "failed"))
                        == (*op == "start"),
                    "终端状态已改变，请刷新后重试"
                );
                t.sync_remote(app);
                t.stop();
                if let Err(e) = t.start(app, None, true).await {
                    t.state = "failed".into();
                    t.detail = e.to_string();
                    self.changed(app);
                    return Err(e);
                }
                json!({"terminal":t.meta()})
            }
            _ => bail!("未知操作"),
        };
        self.changed(app);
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
