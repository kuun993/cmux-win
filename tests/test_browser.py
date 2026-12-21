import asyncio
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer

import browser_automation
import browser_cli


class BrowserCommandTests(unittest.TestCase):
    def test_surface_and_screenshot_syntax(self):
        expected = {"action": "click", "target": "@e3", "surface": "surface:1"}
        for args in (["--surface", "surface:1", "click", "@e3"],
                     ["click", "--json", "@e3", "--surface", "surface:1"],
                     ["surface:1", "click", "@e3"]):
            self.assertEqual(browser_cli.parse(args), expected)
        self.assertEqual(browser_cli.parse(["screenshot", "page.png"]),
                         browser_cli.parse(["screenshot", "--out", "page.png"]))

    def test_localhost_is_local_unless_forwarding_is_explicit(self):
        with patch.object(browser_cli, "post") as post:
            self.assertEqual(browser_cli.target_url("localhost:5173/a", False, None, "base"),
                             "http://localhost:5173/a")
            redirect = "localhost:5173/login?next=https://example.org"
            self.assertEqual(browser_cli.target_url(redirect, False, None, "base"), "http://" + redirect)
            post.assert_not_called()
            post.return_value = {"local_port": 32123}
            result = browser_cli.target_url("http://[::1]:5173/a?q=%2F#here", True, "project", "base")
            self.assertEqual(result, "http://127.0.0.1:32123/a?q=%2F#here")
            post.assert_called_once_with("base", "/api/port-forward", {"port": 5173, "profile_id": "project"})
            result = browser_cli.target_url("8080", True, None, "base")
            self.assertEqual(result, "http://127.0.0.1:32123/")
            post.assert_called_with("base", "/api/port-forward", {"port": 8080})

    def test_invalid_targets_do_not_forward_or_launch(self):
        with patch.object(browser_cli, "post") as post:
            for url in ("file:///tmp/test", "javascript:alert(1)", "localhost:0", "localhost:65536",
                        "https://example.org/", "http://wrong@localhost:3000/"):
                with self.subTest(url=url), self.assertRaises(ValueError):
                    browser_cli.target_url(url, True, None, "base")
            post.assert_not_called()


class BrowserApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app = web.Application()
        browser_automation.register(app)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.headers = {"X-Cmux-Browser": "1"}

    async def test_view_requires_local_same_origin_and_only_accepts_ui_actions(self):
        origin = str(self.client.make_url("/")).rstrip("/")
        headers = {"Origin": origin, "X-Cmux-View": "1"}
        response = await self.client.post("/api/browser/view", headers=headers, json={"action": "list"})
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["surfaces"], [])
        for overrides in ({"Origin": "null"}, {"Origin": "http://127.0.0.1:1"},
                          {"Sec-Fetch-Site": "cross-site"}, {"X-Cmux-View": ""},
                          {"Host": "example.org", "Origin": "http://example.org"}):
            response = await self.client.post("/api/browser/view", headers={**headers, **overrides},
                                              json={"action": "list"})
            self.assertEqual(response.status, 403)
        for spoofed in (self.headers, {"X-Cmux-View": "1"}):
            response = await self.client.post("/api/browser/view", headers=spoofed, json={"action": "list"})
            self.assertEqual(response.status, 403)
        for action in ("eval", "click", "fill", "screenshot", "snapshot"):
            response = await self.client.post("/api/browser/view", headers=headers, json={"action": action})
            self.assertEqual(response.status, 403)

    async def test_shutdown_releases_browser_and_rejects_new_pages(self):
        with patch.object(browser_automation.BrowserSessions, "stop") as stop:
            await self.client.server.app.shutdown()
            stop.assert_awaited_once()
        response = await self.client.post("/api/browser", headers=self.headers, json={"action": "list"})
        self.assertNotEqual(response.status, 200)
        self.assertIn("stopping", (await response.json())["error"])

    async def test_windows_uses_separate_edge_then_chromium_if_unavailable(self):
        driver = AsyncMock()
        driver.chromium.launch.side_effect = [OSError(), "browser"]
        with patch.object(sys, "platform", "win32"):
            self.assertEqual(await browser_automation.launch(driver), "browser")
        calls = driver.chromium.launch.await_args_list
        self.assertEqual(calls[0].kwargs, {"channel": "msedge", "headless": True, "chromium_sandbox": True})
        self.assertEqual(calls[1].kwargs, {"headless": True, "chromium_sandbox": True})

    async def test_web_pages_are_denied_and_bad_requests_do_not_start_browser(self):
        for headers in ({}, {**self.headers, "Origin": "http://example.org"},
                        {**self.headers, "Sec-Fetch-Site": "same-origin"}):
            response = await self.client.post("/api/browser", headers=headers, json={"action": "list"})
            self.assertEqual(response.status, 403)
        response = await self.client.post("/api/browser", headers=self.headers, data='{"action":"list"}')
        self.assertEqual(response.status, 403)
        with patch.dict(sys.modules, {"playwright.async_api": None}):
            for payload in ([], {"action": "open", "url": "file:///tmp/test"}, {"action": "other"}):
                response = await self.client.post("/api/browser", headers=self.headers, json=payload)
                self.assertEqual(response.status, 400)
            response = await self.client.post("/api/browser", headers=self.headers,
                                              json={"action": "open", "url": "http://localhost/"})
            self.assertNotEqual(response.status, 200)
            self.assertIn("pip install playwright", (await response.json())["error"])
            response = await self.client.post("/api/browser", headers=self.headers, json={"action": "list"})
            self.assertEqual((await response.json())["surfaces"], [])


@unittest.skipUnless(os.getenv("CMUX_WIN_BROWSER_TEST") == "1", "set CMUX_WIN_BROWSER_TEST=1 with Playwright")
class RealBrowserTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.forward_requests = []

        async def forward(request):
            self.forward_requests.append(await request.json())
            return web.json_response({"local_port": self.server.port})

        async def page(request):
            return web.Response(content_type="text/html", text="""
                <!doctype html><title>Browser test</title>
                <label>姓名<input id="name"></label>
                <button onclick="document.querySelector('p').textContent =
                    document.querySelector('input').value">OK</button>
                <p></p><a href="/missing">error page</a>
            """)

        app = web.Application()
        app.router.add_post("/api/port-forward", forward)
        app.router.add_get("/page", page)
        self.sessions = browser_automation.register(app)
        static = Path(__file__).resolve().parents[1] / "static"

        async def desktop(request):
            return web.FileResponse(static / "index.html")

        app.router.add_get("/", desktop)
        app.router.add_static("/static", static)
        self.server = TestServer(app)
        await self.server.start_server()
        self.addAsyncCleanup(self.server.close)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.workdir = Path(tmp.name)

    async def cli(self, *args, success=True):
        command = Path(__file__).resolve().parents[1] / "cli.py"
        proc = await asyncio.create_subprocess_exec(
            sys.executable, str(command), "browser", *args,
            cwd=self.workdir, env=dict(os.environ, CMUX_WIN_PORT=str(self.server.port), PYTHONUTF8="1"),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(proc.communicate(), 45)
        if not success:
            self.assertNotEqual(proc.returncode, 0)
            return stderr.decode()
        self.assertEqual(proc.returncode, 0, stderr.decode())
        return json.loads(stdout)

    async def test_persistent_page_across_cli_processes_and_isolated_contexts(self):
        url = str(self.server.make_url("/page"))
        first = await self.cli("open", url)
        self.assertEqual(first["http_status"], 200)
        surface = first["surface"]
        snap = await self.cli("snapshot", "--surface", surface)
        self.assertEqual((snap["ready_state"], snap["title"]), ("complete", "Browser test"))
        self.assertIn("姓名", snap["snapshot"])
        ref = re.search(r'button "OK" \[ref=(\w+)\]', snap["snapshot"]).group(1)
        await self.cli("fill", "#name", "测试")
        await self.cli("click", "@" + ref)
        await self.cli("wait", "--text", "测试")
        self.assertEqual((await self.cli("eval", "document.querySelector('p').textContent"))["result"], "测试")
        self.assertIn("JSON", await self.cli("eval", "NaN", success=False))
        await self.cli("eval", "localStorage.setItem('marker', 'first')")
        screenshot = await self.cli("screenshot", "--out", "验收.png", "--full-page")
        path = self.workdir / "验收.png"
        self.assertEqual(Path(screenshot["path"]), path)
        self.assertTrue(path.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))
        second = await self.cli("open", "--profile", "demo", "localhost:5173/page?q=1#id")
        self.assertEqual(self.forward_requests, [{"profile_id": "demo", "port": 5173}])
        self.assertEqual(second["url"], url + "?q=1#id")
        self.assertEqual((await self.view("list"))["surfaces"][-1]["profile_id"], "demo")
        self.assertIsNone((await self.cli("eval", "localStorage.getItem('marker')"))["result"])
        self.assertEqual((await self.cli("--surface", surface, "eval", "localStorage.getItem('marker')"))["result"], "first")
        await self.cli("goto", url + "?next=1", "--surface", surface)
        self.assertEqual((await self.cli("eval", "--surface", surface, "localStorage.getItem('marker')"))["result"], "first")
        self.assertEqual(len((await self.cli("list"))["surfaces"]), 2)
        await self.cli("close", "--surface", surface)
        self.assertIn("surface", await self.cli("snapshot", "--surface", surface, success=False))
        self.assertEqual((await self.cli("close"))["surface"], second["surface"])
        self.assertEqual((await self.cli("list"))["surfaces"], [])
        self.assertIn("404", await self.cli("open", url + "/absent", success=False))
        self.assertEqual((await self.cli("list"))["surfaces"], [])

    async def view(self, action, surface=None, status=200, **fields):
        payload = {"action": action, **fields}
        if surface:
            payload["surface"] = surface
        origin = str(self.server.make_url("/")).rstrip("/")
        async with ClientSession(headers={"X-Cmux-View": "1", "Origin": origin}) as client:
            async with client.post(origin + "/api/browser/view", json=payload) as response:
                result = await response.json()
                self.assertEqual(response.status, status, result.get("error"))
                return result

    async def test_takeover_resumes_the_same_page_without_routing_to_a_new_task(self):
        url = str(self.server.make_url("/page"))
        first = (await self.cli("open", url))["surface"]
        await self.cli("fill", "#name", "original")
        task = await self.sessions.open_task(url, workspace_id="wk", task_id="task1")
        second = task["surface"]
        self.assertEqual((task["http_status"], task["ready_state"]), (200, "complete"))
        self.assertNotEqual(first, second)
        self.assertEqual((await self.view("verify", second))["title"], "Browser test")
        listed = (await self.view("list"))["surfaces"]
        self.assertEqual((listed[-1]["workspace_id"], listed[-1]["task_id"]), ("wk", "task1"))
        self.assertNotIn("original", json.dumps(listed))
        self.assertEqual((await self.cli("url"))["surface"], first)
        await self.view("pause", status=400)
        await self.view("text", second, text="wrong", status=400)
        await self.view("pause", first)
        for args in (("fill", "#name", "wrong"), ("eval", "document.title"), ("close",)):
            error = await self.cli(*args, "--surface", first, success=False)
            self.assertIn("paused", error)
        await self.view("eval", first, status=403, expression="document.body.innerText = ''")
        frame = await self.view("frame", first)
        self.assertTrue(frame["jpeg"].startswith("/9j/"))
        self.assertTrue(frame["paused"])
        await self.view("point", first, x=-1, y=0, status=400)
        await self.view("point", first, x=100, y=17)
        await self.view("key", first, key="Control+a")
        await self.view("text", first, text="人工接管")
        await self.view("resume", first)
        await self.view("text", first, text="wrong", status=400)
        await self.cli("click", "button", "--surface", first)
        await self.cli("wait", "--text", "人工接管", "--surface", first)
        self.assertEqual((await self.cli("eval", "--surface", second,
                                         "document.querySelector('input').value"))["result"], "")
        await self.view("close", first)
        await self.view("frame", first, status=400)
        self.assertEqual(len((await self.view("list"))["surfaces"]), 1)

    async def test_verification_reflects_navigation_by_click_instead_of_the_initial_status(self):
        page = await self.view("open", url=str(self.server.make_url("/page")))
        surface = page["surface"]
        await self.cli("click", "a", "--surface", surface)
        latest = await self.view("verify", surface)
        self.assertEqual(latest["url"], str(self.server.make_url("/missing")))
        self.assertEqual(latest["http_status"], 404)

    async def test_visible_workbench_receives_new_cli_pages_without_waiting_for_a_poll_interval(self):
        pending = asyncio.create_task(self.view("list", known=[]))
        try:
            await asyncio.sleep(0.15)
            self.assertFalse(pending.done())
            page = await self.cli("open", str(self.server.make_url("/page")))
            result = await asyncio.wait_for(pending, timeout=1)
            self.assertEqual([row["surface"] for row in result["surfaces"]], [page["surface"]])
        finally:
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)

    async def test_externally_closed_page_leaves_no_dead_surface(self):
        page = await self.view("open", url=str(self.server.make_url("/page")))
        await self.sessions.pages[page["surface"]].page.close()
        self.assertEqual((await self.view("list"))["surfaces"], [])

    async def test_stop_interrupts_an_inflight_command(self):
        page = await self.view("open", url=str(self.server.make_url("/page")))
        surface = page["surface"]
        pending = asyncio.create_task(self.sessions.run({
            "action": "wait", "target": "#never", "surface": surface,
        }))
        try:
            await asyncio.sleep(0.1)
            self.assertFalse(pending.done())
            await asyncio.wait_for(self.view("close", surface), 3)
            self.assertTrue(pending.done())
            self.assertEqual((await self.view("list"))["surfaces"], [])
        finally:
            await asyncio.gather(pending, return_exceptions=True)

    async def test_live_workbench_controls_the_cli_surface_and_preserves_quick_preview(self):
        from playwright.async_api import async_playwright

        url = str(self.server.make_url("/page"))
        async with async_playwright() as driver:
            browser = await browser_automation.launch(driver)
            try:
                desktop = await browser.new_page(viewport={"width": 1150, "height": 720})
                desktop.set_default_timeout(7000)
                await desktop.goto(str(self.server.make_url("/")))
                await desktop.wait_for_function("!!window.workspaceBrowser")
                first = (await self.cli("open", url))["surface"]
                await desktop.wait_for_function(
                    "id => document.querySelector('#wb-surfaces').value === id", arg=first)
                screen = desktop.locator("#wb-screen")
                await screen.wait_for()
                await desktop.get_by_role("button", name="原始大小").click()
                width = await screen.evaluate("el => el.naturalWidth")
                self.assertEqual((await screen.bounding_box())["width"], width)
                await desktop.get_by_role("button", name="适应窗口").click()
                await self.cli("fill", "#name", "Agent")
                await desktop.locator("#wb-take").click()
                await desktop.get_by_role("button", name="恢复自动化").wait_for()
                task = await self.sessions.open_task(url, workspace_id="wk", task_id="task2")
                await desktop.wait_for_function(
                    "id => [...document.querySelector('#wb-surfaces').options].some(o => o.value === id)",
                    arg=task["surface"])
                self.assertEqual(await desktop.locator("#wb-surfaces").input_value(), first)
                await self.view("close", task["surface"])
                box = await screen.bounding_box()
                width = await screen.evaluate("el => el.naturalWidth")
                await screen.click(position={"x": 100 * box["width"] / width,
                                             "y": 17 * box["width"] / width})
                await desktop.keyboard.press("Control+a")
                await desktop.keyboard.type("human")
                await desktop.locator("#wb-take").click()
                await desktop.get_by_role("button", name="人工接管").wait_for()
                self.assertEqual((await self.cli("eval", "--surface", first,
                                                  "document.querySelector('input').value"))["result"], "human")
                second = await desktop.evaluate(
                    "() => workspaceBrowser.open({url:'localhost:5173/page?q=1#id', profile_id:'demo'})")
                self.assertEqual(second["url"], url + "?q=1#id")
                self.assertEqual(self.forward_requests, [{"profile_id": "demo", "port": 5173}])
                status = await desktop.evaluate("id => workspaceBrowser.verify(id)", second["surface"])
                self.assertEqual((status["title"], status["ready_state"]), ("Browser test", "complete"))
                await desktop.set_viewport_size({"width": 700, "height": 690})
                await desktop.locator("#wb-stop").click()
                await desktop.wait_for_function(
                    "id => ![...document.querySelector('#wb-surfaces').options].some(o => o.value === id)",
                    arg=second["surface"])
                self.assertEqual([item["surface"] for item in (await self.cli("list"))["surfaces"]], [first])
                await desktop.get_by_role("button", name="快速预览").click()
                await desktop.locator("#browser-url").wait_for()
            finally:
                await browser.close()
