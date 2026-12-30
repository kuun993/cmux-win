//! Workspace templates and the links between templates and running instances.
use super::*;

fn templates(app: &App) -> Result<Vec<Value>> {
    let path = app.paths.data.join("templates.json");
    let mut v = if path.exists() {
        read_json(path)?
    } else {
        serde_json::from_str(include_str!("../../../../templates.json"))?
    };
    if v.is_object() {
        v = v["templates"].take();
    }
    v.as_array().cloned().context("模板记录损坏")
}

fn command_tab(tpl: &Value) -> Result<&Value> {
    match tpl["layout"]["tabs"].as_array().map(Vec::as_slice) {
        Some([tab]) if tab["kind"] == "custom" => Ok(tab),
        _ => bail!("请选择单个自定义命令模板"),
    }
}

// UI-created commands use the same lossless Windows protection as remembered
// launches. Hand-written templates with a literal "command" remain readable.
fn stored_command(spec: &Value) -> Result<Value> {
    Ok(
        json!({"kind":"custom","title":spec["title"],"shell_profile":spec["shell_profile"],
        "launcher":history::encode_launcher(spec)?}),
    )
}

fn command_settings(tab: &Value) -> Result<Value> {
    match tab["launcher"].as_str() {
        Some(data) => history::decode_launcher(data),
        None => Ok(tab.clone()),
    }
}

fn command_layout(tab: Value) -> Value {
    json!({"type":"leaf","active":0,"tabs":[tab]})
}

fn write_templates(app: &App, all: &[Value]) -> Result<()> {
    atomic(
        &app.paths.data.join("templates.json"),
        &serde_json::to_vec_pretty(&json!({"templates":all}))?,
    )
}

fn context_for(node: &Value, profile: &Value, cwd: &str, context: &mut Value) {
    if node["type"] == "split" {
        context_for(&node["a"], profile, cwd, context);
        context_for(&node["b"], profile, cwd, context);
    } else if let Some(tabs) = node["tabs"].as_array() {
        for tab in tabs {
            if !matches!(s(tab, "kind"), "shell" | "custom") && tab["profile_id"].is_null() {
                context["profile_id"] = profile.clone();
            }
            if !tab["launcher"].is_string()
                && ["remote_cwd", "command", "title"]
                    .iter()
                    .any(|k| s(tab, k).contains("{remote_cwd}"))
            {
                context["remote_cwd"] = json!(cwd);
            }
        }
    }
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
        if item["kind"] == "custom" && item["launcher"].is_string() {
            let settings = command_settings(item)?;
            for key in ["shell_profile", "command", "local_cwd", "wsl_distro"] {
                v[key] = settings[key].clone();
            }
        } else {
            for k in ["remote_cwd", "command", "title"] {
                if let Some(text) = v[k].as_str() {
                    v[k] = json!(text.replace("{remote_cwd}", cwd));
                }
            }
        }
        let t = Term::new(wid, app.remote.spec(&v)?, app.remote.buffer_limit());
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
    fn template(&self, node: &Value) -> Result<Value> {
        if node["type"] == "split" {
            let mut t = split(
                self.template(&node["a"])?,
                self.template(&node["b"])?,
                s(node, "dir"),
                node["ratio"].as_f64().unwrap_or(0.5),
            );
            if let Some(obj) = t.as_object_mut() {
                obj.remove("id");
            }
            return Ok(t);
        }
        let mut tabs = vec![];
        if let Some(ids) = node["tabs"].as_array() {
            for tid in ids {
                if let Some(t) = tid.as_str().and_then(|v| self.terms.get(v))
                    && t.spec["kind"] != "task"
                {
                    if t.spec["kind"] == "custom" {
                        tabs.push(stored_command(&t.spec)?);
                        continue;
                    }
                    let mut item = t.spec.clone();
                    item.as_object_mut().unwrap().retain(|k, _| {
                        matches!(
                            k.as_str(),
                            "kind"
                                | "title"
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
            return Ok(Value::Null);
        }
        Ok(
            json!({"type":"leaf","tabs":tabs,"active":node["active"].as_u64().unwrap_or(0).min(tabs.len()as u64-1)}),
        )
    }

    fn capture_layout(&self, ws: &Value, name: &str, all: &[Value]) -> Result<Value> {
        if !ws["layout"].is_null() {
            let layout = self.template(&ws["layout"])?;
            ensure!(!layout.is_null(), "当前工作区没有可保存的终端");
            return Ok(layout);
        }
        if let Some(data) = self.workspace_commands.get(s(ws, "id")) {
            return Ok(command_layout(
                json!({"kind":"custom","title":name,"launcher":data,
                "shell_profile":history::decode_launcher(data)?["shell_profile"]}),
            ));
        }
        let original = all
            .iter()
            .find(|t| t["id"].is_string() && t["id"] == ws["template_id"])
            .context("当前工作区没有终端")?;
        Ok(original["layout"].clone())
    }

    pub(super) fn template_request(
        &mut self,
        app: &App,
        method: &str,
        parts: &[&str],
        body: &Value,
    ) -> Result<Value> {
        let mut all = templates(app)?;
        let mut capture = None;
        let mut replace = None;
        let mut tpl = match (method, parts) {
            ("GET", []) => {
                return Ok(json!({"templates":all,"file":app.paths.data.join("templates.json")}));
            }
            ("POST", ["custom"]) => json!({"id":id("tpl"),"icon":"code","description":""}),
            ("POST", ["from-workspace"]) => {
                let index = self.index(s(body, "workspace_id"))?;
                capture = Some(index);
                json!({"id":id("tpl"),"icon":"zap","description":"","name":self.ws[index]["name"]})
            }
            ("GET", [key, "command"]) => {
                let tpl = all.iter().find(|t| t["id"] == *key).context("模板不存在")?;
                return command_settings(command_tab(tpl)?);
            }
            ("POST", [key, action @ ("edit" | "duplicate")]) => {
                let index = all
                    .iter()
                    .position(|t| t["id"] == *key)
                    .context("模板不存在")?;
                let mut item = all[index].clone();
                if *action == "duplicate" {
                    item["id"] = json!(id("tpl"));
                } else {
                    replace = Some(index);
                    if let Some(wid) = body["workspace_id"].as_str() {
                        capture = Some(self.index(wid)?);
                    }
                }
                item
            }
            ("DELETE", [key]) => {
                all.retain(|t| t["id"] != *key);
                write_templates(app, &all)?;
                for w in &mut self.ws {
                    if w["template_id"] == *key
                        && let Some(fields) = w.as_object_mut()
                    {
                        fields.remove("template_id");
                        fields.remove("template_context");
                    }
                }
                self.changed(app);
                return Ok(json!({"ok":true,"templates":all}));
            }
            _ => bail!("未知操作"),
        };
        let name = body["name"]
            .as_str()
            .unwrap_or(s(&tpl, "name"))
            .trim()
            .to_string();
        ensure!(
            !name.is_empty() && name.chars().count() <= 80 && !name.chars().any(char::is_control),
            "请输入有效的模板名称（最多 80 字）"
        );
        tpl["name"] = json!(name);
        if let Some(desc) = body["description"].as_str() {
            tpl["description"] = json!(desc.trim().chars().take(200).collect::<String>());
        }
        if let Some(index) = capture {
            tpl["layout"] = self.capture_layout(&self.ws[index], &name, &all)?;
            if replace.is_some() {
                // The old description may refer to a completely different layout.
                tpl["description"] = json!("");
            }
            if command_tab(&tpl).is_ok() {
                tpl["layout"]["tabs"][0]["title"] = json!(name);
            }
        } else if parts == ["custom"] || body.get("command").is_some() {
            if parts != ["custom"] {
                command_tab(&tpl)?;
            }
            let spec = app.remote.spec(&json!({"kind":"custom","command":body["command"],"title":name,
                "shell_profile":body["shell_profile"], "local_cwd":body["local_cwd"], "wsl_distro":body["wsl_distro"]}))?;
            ensure!(
                body["shell_profile"].is_null() || spec["shell_profile"] == body["shell_profile"],
                "无效的终端类型"
            );
            tpl["layout"] = command_layout(stored_command(&spec)?);
        } else if command_tab(&tpl).is_ok() && body["name"].is_string() {
            tpl["layout"]["tabs"][0]["title"] = json!(name);
        }
        if let Some(index) = replace {
            all[index] = tpl.clone();
        } else {
            all.push(tpl.clone());
        }
        write_templates(app, &all)?;
        if let Some(index) = capture
            && replace.is_none()
            && self.ws[index]["template_id"].is_null()
        {
            // A matching, previously remembered launcher now lives in the template.
            // Keep unrelated workspace overrides, including those in split layouts.
            let wid = s(&self.ws[index], "id");
            if let Some(data) = self.workspace_commands.get(wid)
                && let Ok(old) = history::decode_launcher(data)
                && let Ok(saved) = command_tab(&tpl).and_then(command_settings)
                && old == saved
            {
                self.workspace_commands.remove(wid);
            }
            self.ws[index]["template_id"] = tpl["id"].clone();
            self.changed(app);
        }
        Ok(json!({"template":tpl,"templates":all}))
    }

    pub(super) async fn instantiate(&mut self, app: &App, d: &Value) -> Result<Value> {
        ensure!(!s(d, "id").is_empty(), "模板不存在");
        let tpl = templates(app)?
            .into_iter()
            .find(|t| t["id"] == d["id"])
            .context("模板不存在")?;
        let target = d["workspace_id"]
            .as_str()
            .map(|wid| self.index(wid))
            .transpose()?;
        if let Some(i) = target {
            ensure!(
                self.ws[i]["template_id"] == tpl["id"] && self.ws[i]["layout"].is_null(),
                "请先选择该模板的空工作区"
            );
        }
        let prior = target
            .map(|i| &self.ws[i]["template_context"])
            .unwrap_or(&Value::Null);
        let cfg = app.remote.config();
        let pid = if prior["profile_id"].is_string() {
            &prior["profile_id"]
        } else if d["profile_id"].is_string() {
            &d["profile_id"]
        } else {
            &cfg["active_profile"]
        };
        let profiles = app.remote.profiles();
        let profile = profiles
            .as_array()
            .and_then(|a| a.iter().find(|p| p["id"] == *pid))
            .context("服务器不存在")?;
        let cwd = prior["remote_cwd"]
            .as_str()
            .or_else(|| d["remote_cwd"].as_str())
            .filter(|v| !v.is_empty())
            .unwrap_or(s(profile, "default_remote_cwd"));
        let mut context = Value::Null;
        context_for(&tpl["layout"], pid, cwd, &mut context);
        if target.is_none()
            && d["reuse"] == true
            && let Some(ws) = self
                .ws
                .iter()
                .filter(|w| w["template_id"] == tpl["id"] && w["template_context"] == context)
                .max_by_key(|w| {
                    (
                        self.active.as_deref() == w["id"].as_str(),
                        !w["layout"].is_null(),
                    )
                })
        {
            self.active = Some(s(ws, "id").to_owned());
            return Ok(json!({"workspace":ws,"reused":true}));
        }
        let wid = target
            .map(|i| s(&self.ws[i], "id").to_string())
            .unwrap_or_else(|| id("w"));
        let mut pending = vec![];
        let layout = plan(&tpl["layout"], &wid, pid, cwd, &mut pending, app)?;
        ensure!(!pending.is_empty(), "模板没有终端");
        // A stale template must not apply another pane's startup dimensions.
        if let Some(grids) = d["grids"].as_array()
            && grids.len() == pending.len()
        {
            for (t, grid) in pending.iter_mut().zip(grids) {
                t.initial_grid(grid)?;
            }
        }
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
        let mut ws = target.map(|i|self.ws[i].clone()).unwrap_or_else(||json!({"id":wid,
            "name":s(&tpl,"name").replace("{remote_cwd}",cwd),"created_at":now(),"template_id":tpl["id"]}));
        ws["layout"] = layout;
        ws["template_context"] = context;
        if let Some(i) = target {
            self.ws[i] = ws.clone();
        } else {
            self.ws.push(ws.clone());
        }
        self.active = Some(wid);
        Ok(json!({"workspace":ws,"terminal_id":tid}))
    }
}
