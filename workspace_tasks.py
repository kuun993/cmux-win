"""Local Git task workspaces. Never replay a saved agent or service on startup."""

import asyncio
import json
import logging
import os
import re
import shlex
import shutil
import socket
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

from aiohttp import ClientError, ClientSession, ClientTimeout, web

LABELS = {"codex": "Codex", "claude": "Claude Code", "gemini": "Gemini", "manual": "本机终端"}
BATCH = {"codex": ["exec"], "claude": ["-p"], "gemini": ["-p"]}
# Use the JavaScript entrypoint directly rather than passing user text through a batch file.
NODE_CLI = {
    "codex": "@openai/codex/bin/codex.js", "claude": "@anthropic-ai/claude-code/cli.js",
    "gemini": "@google/gemini-cli/dist/index.js", "npm": "npm/bin/npm-cli.js",
}
LIVE_STATES = ("running", "waiting", "checking")


def executable(name):
    binary = shutil.which(name)
    if not binary:
        return None
    if Path(binary).suffix.lower() in (".bat", ".cmd", ".ps1"):
        node = shutil.which("node")
        script = Path(binary).parent / "node_modules" / NODE_CLI.get(name, "")
        return [node, str(script)] if node and script.is_file() else None
    return [binary]


def agent_commands(server):
    commands = {key: executable(key) for key in BATCH}
    try:
        codex = server.find_codex_argv()
        if Path(codex[0]).suffix.lower() not in (".bat", ".cmd", ".ps1"):
            commands["codex"] = codex
    except RuntimeError:
        pass
    commands["manual"] = executable("cmd.exe" if os.name == "nt" else "sh")
    return commands


def task_argv(spec):
    # Private specs are deliberately omitted from snapshots, templates and state.json.
    if spec.get("kind") != "task" or not spec.get("_argv"):
        raise ValueError("请从任务面板确认启动")
    return list(spec["_argv"])


def text(value, limit=6000):
    if not isinstance(value, str) or re.search(r"[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]", value):
        raise ValueError("输入包含无效控制字符")
    if not value.strip() or len(value) > limit:
        raise ValueError(f"请输入 1 至 {limit} 个字符")
    return value.strip()


def service_argv(command, port):
    args = shlex.split(text(command, 1000))
    exe = executable(args[0]) if args else None
    if not exe:
        raise ValueError("找不到服务程序，请使用 PATH 中的可执行文件或 npm")
    return exe + [arg.replace("{port}", str(port)) for arg in args[1:]]


def agent_argv(commands, task, review=None):
    name = task["agent"]
    argv = commands.get(name)
    if not argv:
        raise ValueError(f"{LABELS[name]} 不可用，请检查安装和 PATH")
    if name == "manual":
        return argv
    args = BATCH[name] if task["mode"] == "batch" else (["-i"] if name == "gemini" else [])
    prompt = f'开发任务（服务端口 PORT={task["port"]}）\n' + task["prompt"]
    if review:
        prompt += "\n请结合当前工作树按审阅意见修改：\n" + review
    return argv + args + [prompt]


def run(path, argv, *, limit=256000):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_LFS_SKIP_SMUDGE="1",
               GIT_NO_LAZY_FETCH="1", GH_PROMPT_DISABLED="1")
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(
            argv, cwd=path, env=env, stdin=subprocess.DEVNULL, stdout=output,
            stderr=subprocess.PIPE, timeout=60, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if result.returncode:
            if argv[0] == "gh":
                raise ValueError("无法查询 PR，请检查 gh 登录状态和仓库远端")
            error = result.stderr[:500].decode("utf-8", "replace").strip()
            raise ValueError(error or "Git 操作失败")
        output.seek(0)
        data = output.read(limit + 1)
    return data[:limit].decode("utf-8", "replace").rstrip("\n") + ("\n… 已截断" if len(data) > limit else "")


def git(path, *args):
    return run(path, ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                      "-c", "core.quotepath=false", *args])


def repository(raw):
    raw = text(raw, 2048)
    if raw.startswith(("//", "\\\\")) or not Path(raw).is_absolute():
        raise ValueError("请选择本机 Git 仓库的绝对目录")
    root = Path(git(raw, "rev-parse", "--show-toplevel")).resolve(strict=True)
    return str(root), git(root, "rev-parse", "--verify", "HEAD^{commit}")


def worktree(task):
    path, repo = Path(task["path"]), Path(task["repo"])
    if (path != repo.parent / ("cmux-" + task["id"]) or not (path / ".git").is_file()
            or path.resolve() != path or Path(repository(str(path))[0]) != path
            or git(path, "branch", "--show-current") != task["branch"]):
        raise ValueError("工作树或分支已改变，请先核对 Git 状态")
    common = ("rev-parse", "--path-format=absolute", "--git-common-dir")
    if Path(git(path, *common)).resolve() != Path(git(repo, *common)).resolve():
        raise ValueError("工作树与原仓库不匹配")
    return path


def finish(task):
    path = worktree(task)
    if git(path, "status", "--porcelain", "--untracked-files=all", "--ignored=matching"):
        raise ValueError("仍有未提交、未跟踪或忽略的文件，请先处理或保留工作树")
    # Do not delete the branch, run a forced removal, or prune other worktrees.
    git(task["repo"], "worktree", "remove", str(path))


def changes(task):
    path = worktree(task)
    return {
        "head": git(path, "rev-parse", "--short", "HEAD"),
        "changes": git(path, "status", "--short", "--branch", "--untracked-files=all"),
        "commits": git(path, "log", "-20", "--oneline", task["base"] + "..HEAD"),
        "diff": git(path, "diff", "--no-ext-diff", "--no-textconv", "--no-color", task["base"], "--"),
    }


def pull_requests(task):
    data = run(worktree(task), ["gh", "pr", "list", "--head", task["branch"], "--state", "all",
                                "--limit", "5", "--json", "number,title,url,state,isDraft,reviewDecision"])
    return {"prs": json.loads(data)}


def free_port(exclude):
    for _ in range(50):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        if port not in exclude:
            return port
    raise ValueError("无法分配独立端口")


class Tasks:
    def __init__(self, server, browser):
        self.server, self.browser = server, browser
        self.file = server.DATA_DIR / "tasks.json"
        self.lock = asyncio.Lock()
        self.checks = {}
        self.tasks = []
        self.load_error = False
        if self.file.exists():
            try:
                self.tasks = json.loads(self.file.read_text(encoding="utf-8"))
                if not isinstance(self.tasks, list):
                    raise ValueError("Invalid task list")
                for task in self.tasks:
                    if (not isinstance(task, dict) or task["agent"] not in LABELS
                            or not re.fullmatch("[0-9a-f]{12}", task["id"])
                            or task["branch"] != f'cmux/{task["agent"]}-{task["id"]}'
                            or not isinstance(task["port"], int) or not 1 <= task["port"] < 65536):
                        raise ValueError("Invalid task record")
                    task.pop("_armed", None)
                    if task["state"] in LIVE_STATES:
                        task.update(state="paused", detail="应用重启，请确认后重新启动")
            except (OSError, KeyError, TypeError, ValueError):
                self.load_error = True
                self.tasks = []

    def save(self):
        tmp = self.file.with_suffix(".tmp")
        rows = [{k: v for k, v in t.items() if not k.startswith("_")} for t in self.tasks]
        tmp.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.file)

    def terminal(self, task, service=False):
        key = "service_id" if service else "terminal_id"
        term = self.server.TERMINALS.get(task.get(key))
        if (term and term.kind == "task" and term.spec.get("task_id") == task["id"]
                and term.spec.get("role") == ("service" if service else "agent")
                and term.workspace_id == task["workspace_id"]):
            return term
        return None

    def public(self, task):
        term, service = self.terminal(task), self.terminal(task, True)
        return {**{k: v for k, v in task.items() if not k.startswith("_")},
                "alive": bool(term and term.alive), "serving": bool(service and service.alive),
                "url": f'http://127.0.0.1:{task["port"]}{task["route"]}'}

    def attach(self, task, service=False):
        s = self.server
        ws = s.workspace_by_id(task["workspace_id"])
        if not ws:
            ws = {"id": s.new_id("w-"), "name": task["title"], "task_id": task["id"],
                  "created_at": time.time(), "layout": None}
            task["workspace_id"] = ws["id"]
            s.WORKSPACES.append(ws)
        if ws.get("task_id") != task["id"]:
            raise ValueError("工作区不匹配")
        term = self.terminal(task, service)
        if not term:
            label = "服务" if service else LABELS[task["agent"]]
            spec = {
                "kind": "task", "task_id": task["id"], "role": "service" if service else "agent",
                "title": f'{label} · {task["port"]}', "subtitle": task["path"],
                "local_cwd": task["path"], "env_port": task["port"],
            }
            term = s.Terminal(spec, ws["id"])
            term.state = "paused"
            task["service_id" if service else "terminal_id"] = term.id
            s.TERMINALS[term.id] = term
            pane = next(s.iter_leaves(ws["layout"]), None)
            if pane:
                pane["tabs"].append(term.id)
            else:
                ws["layout"] = s.leaf(term.id)
        return term

    def launch(self, task, argv, service=False):
        term = self.attach(task, service)
        if term.alive:
            raise ValueError("终端已在运行")
        term.close()
        term.scan_tail = term.notify_tail = ""
        term.spec.update(_argv=argv, local_cwd=task["path"], env_port=task["port"])
        try:
            term.start(asyncio.get_running_loop())
        except Exception:
            term.state = "failed"
            raise ValueError("启动失败，请检查程序和工作树路径") from None
        finally:
            term.spec.pop("_argv", None)
        if not service:
            task.update(state="running", detail="", verification=None, _observed=None, _armed=task["auto"])

    async def create(self, data):
        commands = agent_commands(self.server)
        jobs, prompt = data.get("jobs"), text(data.get("prompt"))
        if not isinstance(jobs, list) or not 1 <= len(jobs) <= 8:
            raise ValueError("请选择 1 至 8 个任务")
        mode, auto = data.get("mode", "interactive"), data.get("auto") is True
        if mode not in ("interactive", "batch"):
            raise ValueError("无效的运行方式")
        service, route = data.get("service", ""), text(data.get("route", "/"), 500)
        if not re.fullmatch(r"/(?!/)[^\s\\#]*", route):
            raise ValueError("验证路径必须以单个 / 开头")
        if not isinstance(service, str):
            raise ValueError("服务命令必须为文本")
        if service:
            service_argv(service, 12345)
        elif auto:
            raise ValueError("自动验证需要先指定服务命令")
        for job in jobs:
            name = job.get("agent") if isinstance(job, dict) else None
            if not isinstance(name, str) or name not in LABELS or not commands.get(name):
                raise ValueError("Agent 不可用，请检查安装和 PATH")
            if job["agent"] == "manual" and (mode == "batch" or auto):
                raise ValueError("本机终端适用于手动执行及验证")
            text(job.get("prompt") or prompt)
        repo, base = await asyncio.to_thread(repository, data.get("repo"))
        created = []
        for job in jobs:
            ident = uuid.uuid4().hex[:12]
            agent, requirement = job["agent"], text(job.get("prompt") or prompt)
            task = {
                "id": ident, "repo": repo, "base": base, "branch": f"cmux/{agent}-{ident}",
                "path": str(Path(repo).parent / ("cmux-" + ident)),
                "port": free_port({t["port"] for t in self.tasks if t["state"] != "archived"}),
                "title": f"{LABELS[agent]} · {requirement.splitlines()[0][:36]}",
                "prompt": requirement, "agent": agent, "mode": mode, "created_at": time.time(),
                "state": "paused", "workspace_id": None, "terminal_id": None, "service_id": None,
                "auto": auto, "service": service, "route": route, "verification": None, "detail": "",
            }
            try:
                await asyncio.to_thread(git, repo, "worktree", "add", "-b", task["branch"], task["path"], base)
            except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
                if not created:
                    raise
                return {"tasks": created, "warning": f"已创建 {len(created)} 个任务，后续工作树创建失败。{exc}"}
            self.tasks.insert(0, task)
            try:
                self.launch(task, agent_argv(commands, task))
            except ValueError as exc:
                task.update(state="failed", detail=str(exc))
            self.save()
            created.append(self.public(task))
        return {"tasks": created}

    def stop(self, task):
        check = self.checks.get(task["id"])
        if check:
            check.cancel()
        for term in (self.terminal(task), self.terminal(task, True)):
            if term:
                term.close()
                term.state = "paused"
        task.update(state="accepted" if task["state"] == "accepted" else "paused",
                    detail="任务进程已停止", _armed=False)

    def check(self, task, start):
        if task["id"] in self.checks:
            raise ValueError("正在验证此任务")
        service = self.terminal(task, True)
        if start and task["service"] and not (service and service.alive):
            with socket.socket() as sock:
                try:
                    sock.bind(("127.0.0.1", task["port"]))
                except OSError:
                    raise ValueError("端口已占用，请检查服务后选择仅验证") from None
            self.launch(task, service_argv(task["service"], task["port"]), True)
        task.update(state="checking", detail="正在等待本机服务和浏览器", verification=None, _armed=False)
        job = asyncio.create_task(self.verify(task, self.terminal(task, True) if start else None))
        self.checks[task["id"]] = job
        job.add_done_callback(lambda _: self.checks.pop(task["id"], None))

    async def verify(self, task, service):
        url = self.public(task)["url"]
        try:
            async with ClientSession(timeout=ClientTimeout(total=2)) as client:
                async with asyncio.timeout(25):
                    for delay in (0, .3, .6, 1, 2, 3, 4, 5):
                        await asyncio.sleep(delay)
                        if service and not service.alive:
                            raise ValueError("服务终端已退出，请检查启动命令和输出")
                        try:
                            async with client.get(url, allow_redirects=False) as response:
                                if not 200 <= response.status < 300:
                                    raise ValueError(f"HTTP {response.status}，请检查服务和验证路径")
                                break
                        except (ClientError, TimeoutError):
                            continue
                    else:
                        raise ValueError("本机服务未就绪，请检查服务终端和端口")
            if service and not service.alive:
                raise ValueError("服务终端已退出")
            if not self.browser:
                raise ValueError("HTTP 已就绪，缺少浏览器会话")
            async with asyncio.timeout(35):
                result = await self.browser.open_task(url, workspace_id=task["workspace_id"], task_id=task["id"])
            if (result.get("ready_state") != "complete" or not 200 <= (result.get("http_status") or 0) < 300
                    or not result.get("url", "").startswith(f'http://127.0.0.1:{task["port"]}/')):
                raise ValueError("浏览器页面未加载完成或已离开本机服务")
            task.update(state="review", detail="页面已加载，请验收功能", verification={
                key: result.get(key) for key in ("title", "url", "ready_state", "http_status", "surface")
            })
        except Exception as exc:
            task.update(state="failed", detail=str(exc).split("\n")[0][:200] or "浏览器验证超时")
        self.save()
        await self.server.push_notification(task["title"], task["detail"], t=self.terminal(task),
                                            state="done" if task["state"] == "review" else "failed")

    async def tick(self):
        async with self.lock:
            changed = False
            for task in self.tasks:
                if task["state"] not in ("running", "waiting"):
                    continue
                term = self.terminal(task)
                status = term.state if term else "closed"
                if status == task.get("_observed"):
                    continue
                task["_observed"] = status
                changed = True
                if status == "done" and task["mode"] == "batch":
                    # Only a successful process exit can complete a batch job.
                    continue
                if status == "exited":
                    code = getattr(term.pty, "exitstatus", None)
                    if code == 0 and task["mode"] == "batch":
                        status = "done"
                    elif code not in (None, 0):
                        task.update(state="failed", detail=f"Agent 退出码 {code}")
                        continue
                    else:
                        status = "paused"
                if status in ("blocked", "waiting", "approval"):
                    task.update(state="waiting", detail=term.state_detail or "等待输入或授权")
                elif status in ("closed", "paused"):
                    task.update(state="paused", detail="终端已关闭或退出，请核实进度")
                elif status == "failed":
                    task.update(state="failed", detail=term.state_detail or "Agent 异常")
                elif status == "done":
                    task.update(state="review", detail="Agent 已报告完成，请审阅")
                    if task.pop("_armed", False):
                        try:
                            await asyncio.to_thread(worktree, task)
                            if self.terminal(task) is not term:
                                task.update(state="paused", detail="任务终端已关闭，已取消自动启动")
                            else:
                                self.check(task, True)
                        except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
                            task.update(state="failed", detail=str(exc))
                elif status == "working":
                    task.update(state="running", detail=term.state_detail)
            if changed:
                await self.persist()

    async def watch(self, app):
        async def monitor():
            while True:
                await asyncio.sleep(1)
                try:
                    await self.tick()
                except Exception:
                    logging.exception("task monitor failed")

        self.monitor = asyncio.create_task(monitor())

    async def shutdown(self, app):
        pending = [self.monitor, *self.checks.values()]
        for item in pending:
            item.cancel()
        await asyncio.gather(*pending, return_exceptions=True)

    async def persist(self):
        self.save()
        self.server.save_state()
        await self.server.broadcast_state()

    async def action(self, task, action, data):
        if task["state"] == "archived":
            raise ValueError("工作树已收尾")
        if action == "diff":
            return await asyncio.to_thread(changes, task)
        if action == "pr":
            return await asyncio.to_thread(pull_requests, task)
        if task["id"] in self.checks and action not in ("open", "stop"):
            raise ValueError("验证尚未完成")
        if action == "open":
            self.attach(task)
        elif action == "stop":
            self.stop(task)
        elif action == "finish":
            if data.get("confirm") != task["branch"]:
                raise ValueError("请确认要收尾的分支")
            if self.public(task)["alive"] or self.public(task)["serving"]:
                raise ValueError("请先停止任务进程")
            ws = self.server.workspace_by_id(task["workspace_id"])
            if ws and any(tid not in (task["terminal_id"], task["service_id"])
                          for pane in self.server.iter_leaves(ws.get("layout")) for tid in pane["tabs"]):
                raise ValueError("工作区中还有其他终端，请核对后再收尾")
            await asyncio.to_thread(finish, task)
            for term in (self.terminal(task), self.terminal(task, True)):
                if term:
                    self.server.close_terminal(term.id)
            ws = self.server.workspace_by_id(task["workspace_id"])
            if ws and ws.get("task_id") == task["id"]:
                ws.pop("task_id")
                if not ws.get("layout"):
                    self.server.close_workspace(ws["id"])
                    if self.server.ACTIVE_WORKSPACE == ws["id"]:
                        remaining = self.server.WORKSPACES
                        self.server.ACTIVE_WORKSPACE = remaining[0]["id"] if remaining else None
            task.update(state="archived", detail="工作树已移除，分支和提交已保留")
        elif action == "state":
            state = data.get("state")
            if state not in ("running", "waiting", "review", "accepted", "failed"):
                raise ValueError("无效状态")
            term = self.terminal(task)
            if state == "running" and not (term and term.alive):
                raise ValueError("请先启动任务")
            task.update(state=state, detail="手动标记", _observed=term.state if term else "closed")
        elif action in ("start", "review", "verify"):
            await asyncio.to_thread(worktree, task)
            if action == "verify":
                self.check(task, data.get("start") is True)
            elif action == "review":
                review = text(data.get("text"), 3000)
                if task["agent"] == "manual":
                    raise ValueError("不能向本机 Shell 发送审阅意见")
                term = self.terminal(task)
                if task["mode"] == "batch":
                    if data.get("restart") is not True:
                        raise ValueError("请确认重新启动 Agent 修改")
                    self.launch(task, agent_argv(agent_commands(self.server), task, review))
                else:
                    if not term or not term.alive:
                        raise ValueError("请先启动 Agent")
                    # One input addressed only to this agent. Do not send raw control keys.
                    message = "审阅意见，请修改并复测：" + " ".join(review.splitlines())
                    try:
                        await term.send_input(message + "\r")
                    except Exception:
                        raise ValueError("写入 Agent 终端失败，请检查状态后重试") from None
                    # A fresh completion signal must be distinguishable from the previous turn.
                    term.scan_tail = ""
                    term.state, term.state_detail = "working", ""
                    task.update(state="running", detail="意见已写入终端，请检查 Agent 回复",
                                _observed=term.state, _armed=task["auto"], verification=None)
            else:
                self.launch(task, agent_argv(agent_commands(self.server), task))
        else:
            raise ValueError("未知任务操作")
        return {"task": self.public(task)}

    async def handle(self, request):
        response = await self.dispatch(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    async def dispatch(self, request):
        if self.load_error:
            return web.json_response({"error": "任务记录损坏，已停止写入，请检查 tasks.json"}, status=500)
        if request.method == "GET":
            commands = agent_commands(self.server)
            return web.json_response({
                "tasks": [self.public(t) for t in self.tasks],
                "git": bool(shutil.which("git")), "gh": bool(shutil.which("gh")),
                "agents": [{"name": k, "label": v, "available": bool(commands.get(k))} for k, v in LABELS.items()],
            })
        if request.content_type != "application/json":
            raise web.HTTPUnsupportedMediaType()
        try:
            data = await request.json()
            if not isinstance(data, dict):
                raise ValueError("请求格式错误")
            async with self.lock:
                ident = request.match_info.get("id")
                if ident:
                    task = next((t for t in self.tasks if t["id"] == ident), None)
                    if not task:
                        return web.json_response({"error": "任务不存在"}, status=404)
                    action = request.match_info["action"]
                    result = await self.action(task, action, data)
                    if action in ("diff", "pr"):
                        return web.json_response(result)
                else:
                    result = await self.create(data)
                await self.persist()
                return web.json_response(result)
        except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
            return web.json_response({"error": str(exc)}, status=400)


def register(app, server, sessions=None):
    manager = Tasks(server, sessions)
    app.router.add_get("/api/tasks", manager.handle)
    app.router.add_post("/api/tasks", manager.handle)
    app.router.add_post("/api/tasks/{id}/{action}", manager.handle)
    app.on_startup.append(manager.watch)
    app.on_shutdown.append(manager.shutdown)
    return manager
