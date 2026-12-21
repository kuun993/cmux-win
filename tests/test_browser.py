import asyncio
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from aiohttp import web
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
                <p></p>
            """)

        app = web.Application()
        app.router.add_post("/api/port-forward", forward)
        app.router.add_get("/page", page)
        browser_automation.register(app)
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
