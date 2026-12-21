"""Local-only task acceptance. Git and HTTP are real, no AI or hosted PR required."""

import asyncio
import json
import os
import queue
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

import workspace_tasks

with patch.dict(sys.modules, winpty=types.SimpleNamespace(PtyProcess=None)):
    import server


class FakePty:
    def __init__(self, argv, *, cwd, env, dimensions):
        self.argv, self.cwd, self.port = argv, cwd, env["PORT"]
        self.output, self.input, self.exitstatus = queue.Queue(), [], None

    def read(self, size):
        return self.output.get()

    def write(self, data):
        self.input.append(data)

    def terminate(self, force):
        self.output.put(None)


def git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args], encoding="utf-8").strip()


class TaskTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.repo = root / "项目 源"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "main")
        (self.repo / "index.txt").write_text("baseline\n")
        (self.repo / ".gitignore").write_text("private/\n")
        git(self.repo, "add", ".")
        git(self.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base")
        (self.repo / "index.txt").write_text("unrelated\n")
        self.enterContext(patch.multiple(
            server, TERMINALS={}, WORKSPACES=[], NOTIFICATIONS=[], ACTIVE_WORKSPACE=None,
            STATE_FILE=root / "state.json", DATA_DIR=root, RESTORE_SESSIONS=True,
            PtyProcess=types.SimpleNamespace(spawn=FakePty),
        ))
        self.addCleanup(self.close_all)
        self.enterContext(patch.object(workspace_tasks, "agent_commands", return_value={
            "codex": ["codex"], "gemini": ["gemini"], "manual": ["cmd.exe"],
        }))
        self.app = web.Application(middlewares=[server.local_origin])
        self.browser = types.SimpleNamespace(open_task=AsyncMock())
        self.manager = workspace_tasks.register(self.app, server, self.browser)
        self.app.router.add_get("/api/state", server.api_state)
        self.app.router.add_post("/api/terminals/{tid}/{action}", server.api_terminal_action)
        self.app.router.add_delete("/api/workspaces/{wid}", server.api_workspace_delete)
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.prompt = '--option "字" & more\nsecond line'
        self.data = {"repo": str(self.repo), "prompt": self.prompt, "jobs": [{"agent": "codex"}]}

    def close_all(self):
        for term in server.TERMINALS.values():
            term.close()

    async def post(self, action="", status=200, **body):
        response = await self.client.post("/api/tasks" + action, json=body)
        data = await response.json()
        self.assertEqual(response.status, status, data)
        return data

    async def create(self, **options):
        return (await self.post(**{**self.data, **options}))["tasks"][0]

    async def test_parallel_worktrees_prompt_isolation_review_and_reopen(self):
        jobs = [{"agent": "codex"}, {"agent": "gemini", "prompt": "separate"}]
        first, second = (await self.post(**{**self.data, "jobs": jobs}))["tasks"]
        for key in ("port", "path", "branch", "terminal_id", "workspace_id"):
            self.assertNotEqual(first[key], second[key])
        for task in (first, second):
            term = server.TERMINALS[task["terminal_id"]]
            self.assertEqual((term.pty.cwd, term.pty.port), (task["path"], str(task["port"])))
            self.assertEqual(git(task["path"], "branch", "--show-current"), task["branch"])
            self.assertEqual((Path(task["path"]) / "index.txt").read_text(), "baseline\n")
            self.assertTrue(term.pty.argv[-1].endswith(task["prompt"]))
            self.assertFalse(term.pty.argv[-1].startswith("-"))
            self.assertNotIn("_argv", term.meta()["spec"])
        self.assertEqual(second["prompt"], "separate")
        self.assertNotIn("second line", server.STATE_FILE.read_text())
        endpoint = "/%s/review" % first["id"]
        await self.post(endpoint, status=400, text="hey\x1b[201~\r")
        first_term = server.TERMINALS[first["terminal_id"]]
        done = b"\x1b]7501;state=done\x07"
        self.assertTrue(first_term._scan_state(done))
        await self.manager.tick()
        await self.post(endpoint, text="改一处\n请复测")
        self.assertTrue(first_term._scan_state(done))
        await self.manager.tick()
        self.assertEqual(next(t for t in self.manager.tasks if t["id"] == first["id"])["state"], "review")
        self.assertEqual(server.TERMINALS[second["terminal_id"]].pty.input, [])
        self.assertIn("改一处", server.TERMINALS[first["terminal_id"]].pty.input[0])
        await self.client.delete("/api/workspaces/" + first["workspace_id"])
        reopened = (await self.post("/%s/open" % first["id"]))["task"]
        self.assertFalse(server.TERMINALS[reopened["terminal_id"]].alive)
        new = (await self.post("/%s/start" % first["id"]))["task"]
        self.assertTrue(server.TERMINALS[new["terminal_id"]].alive)
        await self.post("/%s/start" % first["id"], status=400)
        self.assertEqual((self.repo / "index.txt").read_text(), "unrelated\n")

    async def test_manual_diff_and_conservative_cleanup(self):
        task = await self.create(jobs=[{"agent": "manual"}])
        path, prefix = Path(task["path"]), "/" + task["id"]
        self.assertEqual(server.TERMINALS[task["terminal_id"]].pty.argv, ["cmd.exe"])
        await self.post(prefix + "/review", status=400, text="shell input forbidden")
        await self.post(prefix + "/finish", status=400, confirm=task["branch"])
        await self.post(prefix + "/stop")
        await self.post(prefix + "/finish", status=400, confirm="wrong")
        (path / "index.txt").write_text("delta\n")
        (path / "新文件").write_text("untracked file content")
        result = await self.post(prefix + "/diff")
        self.assertIn("+delta", result["diff"])
        self.assertIn("新文件", result["changes"])
        self.assertNotIn("untracked file content", json.dumps(result))
        self.assertNotIn("delta", (server.DATA_DIR / "tasks.json").read_text(encoding="utf-8"))
        await self.post(prefix + "/finish", status=400, confirm=task["branch"])
        git(path, "add", ".")
        git(path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "done")
        (path / "private").mkdir()
        (path / "private" / "important").write_text("do not discard")
        await self.post(prefix + "/finish", status=400, confirm=task["branch"])
        (path / "private" / "important").unlink()
        (path / "private").rmdir()
        self.assertIn("+delta", (await self.post(prefix + "/diff"))["diff"])
        git(path, "switch", "-qc", "foreign")
        await self.post(prefix + "/finish", status=400, confirm=task["branch"])
        git(path, "switch", "-q", task["branch"])
        await self.post(prefix + "/finish", confirm=task["branch"])
        self.assertFalse(path.exists())
        self.assertEqual(git(self.repo, "show", task["branch"] + ":index.txt"), "delta")
        self.assertEqual((self.repo / "index.txt").read_text(), "unrelated\n")

    async def test_validation_happens_before_mutations(self):
        for change in ({"jobs": [{"agent": "codex"}, {"agent": "claude"}]},
                       {"route": "//host/path"}, {"jobs": []}, {"auto": True}, {"prompt": "\x00"}):
            await self.post(status=400, **{**self.data, **change})
        self.assertEqual(len(git(self.repo, "worktree", "list").splitlines()), 1)
        self.assertEqual(server.WORKSPACES, [])

    async def test_auto_service_only_after_success_and_http_browser_checks(self):
        service = "git --version"
        task = await self.create(auto=True, mode="batch", service=service, route="/health")
        term = server.TERMINALS[task["terminal_id"]]
        term.state = "blocked"
        await self.manager.tick()
        self.assertEqual(len(server.TERMINALS), 1)
        term.alive, term.state, term.pty.exitstatus = False, "exited", 0
        await self.manager.tick()
        self.assertEqual(len(server.TERMINALS), 2)
        self.browser.open_task.assert_not_awaited()
        url = f'http://127.0.0.1:{task["port"]}/health'
        self.browser.open_task.return_value = {"url": url, "title": "Works", "http_status": 200,
                                               "ready_state": "complete", "surface": "surface:1"}
        app = web.Application()

        async def health(request):
            return web.Response(text="<title>Works</title>", content_type="text/html")

        app.router.add_get("/health", health)
        async with TestServer(app, port=task["port"]) as local:
            async with asyncio.timeout(8):
                while not self.browser.open_task.await_count:
                    await asyncio.sleep(.05)
            await self.manager.tick()
            self.browser.open_task.assert_awaited_once_with(
                url, workspace_id=task["workspace_id"], task_id=task["id"])
            data = await (await self.client.get("/api/tasks")).json()
            self.assertEqual(data["tasks"][0]["verification"]["title"], "Works")
            self.assertEqual(local.port, task["port"])

    async def test_failed_exit_does_not_launch_service(self):
        task = await self.create(auto=True, mode="batch", service="git --version")
        term = server.TERMINALS[task["terminal_id"]]
        term.alive, term.state, term.pty.exitstatus = False, "exited", 1
        await self.manager.tick()
        self.assertEqual(len(server.TERMINALS), 1)
        self.browser.open_task.assert_not_awaited()
        saved = json.loads((server.DATA_DIR / "tasks.json").read_text(encoding="utf-8"))
        self.assertEqual(saved[0]["state"], "failed")

    async def test_restart_is_passive_and_service_exit_cannot_verify(self):
        task = await self.create(auto=True, service="git --version")
        endpoint = "/" + task["id"]
        self.close_all()
        server.TERMINALS.clear()
        server.WORKSPACES.clear()
        server.load_state(asyncio.get_running_loop())
        restored = workspace_tasks.Tasks(server, self.browser)
        await restored.tick()
        self.assertEqual(restored.tasks[0]["state"], "paused")
        term = server.TERMINALS[task["terminal_id"]]
        self.assertEqual(term.state, "paused")
        with self.assertRaises(ValueError):
            workspace_tasks.task_argv(term.spec)
        for action in ("start", "restart"):
            response = await self.client.post(f"/api/terminals/{term.id}/{action}")
            self.assertEqual(response.status, 409)
        await self.post(endpoint + "/start")
        term.state = "done"
        await self.manager.tick()
        service = self.manager.terminal(self.manager.tasks[0], True)
        service.close()
        async with asyncio.timeout(4):
            while self.manager.checks:
                await asyncio.sleep(.05)
        self.assertEqual(self.manager.tasks[0]["state"], "failed")
        self.browser.open_task.assert_not_awaited()

    async def test_pr_query_only_on_request_and_batch_ignores_early_done(self):
        task = await self.create(auto=True, mode="batch", service="git --version")
        server.TERMINALS[task["terminal_id"]].state = "done"
        await self.manager.tick()
        self.assertEqual(len(server.TERMINALS), 1)
        # Simulate gh output only. Do not query any live remote.
        with (patch.object(workspace_tasks, "worktree", return_value=task["path"]),
              patch.object(workspace_tasks, "run", return_value='[{"number":7,"state":"OPEN"}]') as gh):
            response = await self.client.get("/api/tasks")
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            gh.assert_not_called()
            data = await self.post("/" + task["id"] + "/pr")
            self.assertEqual(data["prs"][0]["number"], 7)
            self.assertEqual(gh.call_args.args[1][:5], ["gh", "pr", "list", "--head", task["branch"]])

    @unittest.skipUnless(os.getenv("CMUX_WIN_BROWSER_TEST") == "1", "requires Chromium")
    async def test_desktop_task_and_real_service_in_chromium(self):
        from playwright.async_api import async_playwright

        # Run the actual desktop UI and browser integration without a proxy or remote server.
        await self.client.close()

        async def status(request):
            return web.json_response({"profiles": [], "shell_profiles": []})

        class LocalServicePty(FakePty):
            def __init__(self, argv, **kwargs):
                super().__init__(argv, **kwargs)
                self.proc = None
                if argv[0] == sys.executable:
                    expected = ["-I", "-m", "http.server", self.port, "--bind", "127.0.0.1"]
                    if argv[1:] != expected:
                        raise ValueError("unexpected command")
                    Path(self.cwd, "index.html").write_text("<title>Task fixture</title>OK")
                    self.proc = subprocess.Popen(argv, cwd=self.cwd, stdout=subprocess.DEVNULL,
                                                 stderr=subprocess.DEVNULL)

            def terminate(self, force):
                if self.proc and self.proc.poll() is None:
                    self.proc.terminate()
                    self.proc.wait(5)
                super().terminate(force)

        self.enterContext(patch.object(server.PtyProcess, "spawn", LocalServicePty))
        with (patch.dict(sys.modules, server=server), patch.object(server, "api_status", status),
              patch.object(web, "run_app") as runner):
            server.main()
        app = runner.call_args.args[0]
        app.on_startup.remove(server.on_startup)
        app.on_cleanup.remove(server.on_cleanup)
        errors = []
        async with TestServer(app) as desktop, async_playwright() as driver:
            browser = await driver.chromium.launch(headless=True)
            try:
                page = await browser.new_page(viewport={"width": 1180, "height": 780})
                page.on("pageerror", lambda exc: errors.append(str(exc)))
                page.set_default_timeout(12000)
                await page.goto(str(desktop.make_url("/")))
                await page.click('[data-tool="create"]')
                await page.fill("#task-repo", str(self.repo))
                await page.fill("#task-prompt", "Fix <b>x</b>")
                await page.click('[data-do="add"]')
                await page.fill(".task-job:last-child input", "Second task")
                await page.select_option("#task-mode", "batch")
                await page.click("#task-create summary")
                await page.fill("#task-service", f'"{sys.executable}" -I -m http.server {{port}} --bind 127.0.0.1')
                await page.check("#task-auto")
                await page.click('#task-create button[type="submit"]')
                await page.click("#dialog-confirm")
                await page.wait_for_selector("#task-main .task-prompt")
                self.assertEqual(await page.text_content(".task-prompt"), "Fix <b>x</b>")
                agent, second = server.TERMINALS.values()
                self.assertNotEqual(agent.pty.port, second.pty.port)
                self.assertNotEqual(agent.pty.cwd, second.pty.cwd)
                self.assertTrue(second.pty.argv[-1].endswith("Second task"))
                self.assertEqual(second.pty.argv[:2], ["gemini", "-p"])
                second.pty.output.put("\x1b]7501;state=blocked Need input\x07")
                self.assertEqual(agent.pty.argv[:2], ["codex", "exec"])
                agent.pty.exitstatus = 0
                agent.pty.output.put(None)
                await page.wait_for_selector("#task-main .task-success")
                self.assertIn("HTTP 200 · complete · Task fixture", await page.inner_text(".task-success"))
                self.assertTrue(second.alive)
                self.assertIn("等待授权", await page.text_content("#task-list"))
                await page.click('[data-do="diff"]')
                await page.wait_for_selector("#task-diff pre")
                self.assertIn("index.html", await page.text_content("#task-diff pre"))
                await page.set_viewport_size({"width": 390, "height": 740})
                self.assertTrue(await page.eval_on_selector("#task-main", "el=>el.scrollWidth<=el.clientWidth"))
                await page.click('[data-do="browser"]')
                await page.wait_for_selector("#wb-screen:visible")
                self.assertIn("127.0.0.1:", await page.text_content("#wb-url"))
                await page.set_viewport_size({"width": 1180, "height": 780})
                await page.click('#wb-hide')
                await page.click('[data-tool="tasks"]')
                await page.click('#task-list button:has-text("Codex")')
                await page.wait_for_selector("#task-main .task-success")
                await page.fill("#task-feedback", "Review only the first task")
                await page.click('[data-do="review"]')
                await page.click("#dialog-confirm")
                await page.wait_for_selector("#task-main .task-pill[data-status=running]")
                self.assertIn("Review only the first task", agent.pty.argv[-1])
                self.assertNotIn("Review", second.pty.argv[-1])
                service = next(t for t in server.TERMINALS.values() if t.spec["role"] == "service")
                proc = service.pty.proc
                await page.click('[data-do="stop"]')
                await page.click("#dialog-confirm")
                await page.wait_for_selector("#task-main .task-pill[data-status=paused]")
                self.assertIsNotNone(proc.poll())
                self.assertTrue(second.alive)
                self.assertFalse(errors, errors)
            finally:
                await browser.close()
                self.close_all()
