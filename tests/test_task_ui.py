"""Task panel state across real browser events and local API snapshots."""

import asyncio
import os
import unittest
from pathlib import Path

from aiohttp import web
from aiohttp.test_utils import TestServer


@unittest.skipUnless(os.getenv("CMUX_WIN_BROWSER_TEST") == "1", "requires Chromium")
class TaskPanelTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from playwright.async_api import async_playwright

        self.task = dict(id="1234", title="Codex · 测试", agent="codex", mode="interactive", prompt="Edit <b>x</b>",
                         state="review", repo="D:/repo", base="1234abcd", branch="cmux/test", path="D:/work",
                         port=4321, url="http://127.0.0.1:4321/", alive=True, serving=False)
        self.actions = []
        self.pause_next_read = None

        async def fixture(request):
            if request.method == "GET" and request.path == "/api/tasks":
                if self.pause_next_read:
                    started, resume = self.pause_next_read
                    self.pause_next_read = None
                    started.set()
                    await resume.wait()
                return web.json_response(dict(
                    tasks=[self.task], git=True, gh=True,
                    agents=[dict(name=name, label=name, available=True) for name in ("codex", "gemini", "manual")],
                ))
            if request.path == "/api/state":
                return web.json_response(dict(workspaces=[], terminals={}, notifications=[], active_workspace=None))
            if request.path == "/api/status":
                return web.json_response(dict(profiles=[], shell_profiles=[]))
            if request.path == "/api/templates":
                return web.json_response(dict(templates=[]))
            if request.path.startswith("/api/tasks"):
                self.actions.append(request.path)
            if request.path == "/api/tasks/1234/diff":
                return web.json_response(dict(head="1234abcd", changes="", commits="", diff="-old\n+<b>new</b>"))
            raise web.HTTPNotFound()

        app = web.Application()
        app.router.add_static("/static", Path(__file__).resolve().parents[1] / "static")
        app.router.add_route("*", "/api/{path:.*}", fixture)
        desktop = await self.enterAsyncContext(TestServer(app))
        driver = await self.enterAsyncContext(async_playwright())
        browser = await driver.chromium.launch()
        self.addAsyncCleanup(browser.close)
        self.errors = []
        self.page = await browser.new_page(viewport={"width": 1050, "height": 730})
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.set_default_timeout(7000)
        await self.page.goto(str(desktop.make_url("/static/index.html")))

    async def test_live_changes_preserve_review_selection_and_cancel(self):
        page = self.page
        await page.click("[data-tool=tasks]")
        await page.click("[data-do=diff]")
        await page.locator("#task-diff pre").wait_for()
        self.assertEqual(await page.text_content("#task-diff .task-add"), "+<b>new</b>")
        self.assertEqual(await page.locator("#task-diff b, .task-prompt b").count(), 0)
        await page.select_option("#task-state", "accepted")
        await page.fill("#task-feedback", "review draft")
        await page.eval_on_selector("#task-feedback", "el => el.setSelectionRange(1, 4)")
        self.task.update(state="waiting", detail="等待授权")
        await page.locator("#task-main .task-pill[data-status=waiting]").wait_for()
        self.assertEqual(await page.evaluate("""() => {
            const el = document.activeElement;
            return [el.id, el.value, el.selectionStart, el.selectionEnd];
        }"""), ["task-feedback", "review draft", 1, 4])
        self.assertEqual(await page.input_value("#task-state"), "accepted")
        self.assertEqual(await page.text_content("#task-diff pre"), "-old\n+<b>new</b>")
        await page.click("[data-do=review]")
        await page.locator("#dialog-cancel:focus").wait_for()
        await page.keyboard.press("Escape")
        await page.locator("#modal-dialog").wait_for(state="hidden")
        self.assertEqual(await page.input_value("#task-feedback"), "review draft")
        await page.keyboard.press("Escape")
        await page.locator("#workspace-tasks").wait_for(state="hidden")
        self.assertTrue(await page.locator("[data-tool=tasks]").evaluate("el => el === document.activeElement"))
        self.assertEqual(self.actions, ["/api/tasks/1234/diff"])
        self.assertFalse(self.errors)

    async def test_preselected_form_and_directory_picker(self):
        page = self.page
        await page.evaluate("""() => {
            window.pywebview = {api: {choose_directory: async () => 'E:/项目 2'}};
            return workspaceTasks.open({create: true, repo: 'D:/项目 1', prompt: '<i>需求</i>'});
        }""")
        self.assertEqual(await page.input_value("#task-prompt"), "<i>需求</i>")
        self.assertEqual(await page.evaluate("document.activeElement.id"), "task-prompt")
        await page.click("[data-do=browse]")
        self.assertEqual(await page.input_value("#task-repo"), "E:/项目 2")
        await page.click("[data-do=add]")
        await page.fill(".task-job:last-child input", "第二项")
        await page.click(".task-job:first-child [data-do=remove]")
        self.assertEqual(await page.input_value(".task-job input"), "第二项")
        self.assertEqual(await page.input_value(".task-job select"), "gemini")
        await page.evaluate("workspaceTasks.close()")
        await page.evaluate("workspaceTasks.open({id: '1234'})")
        self.assertEqual(await page.text_content(".task-prompt"), "Edit <b>x</b>")
        self.assertFalse(self.actions)
        self.assertFalse(self.errors)

    async def test_reopen_during_initial_load(self):
        page = self.page
        started, resume = self.pause_next_read = asyncio.Event(), asyncio.Event()
        try:
            await page.evaluate("() => { window.firstOpen = workspaceTasks.open({id: '1234'}); }")
            await asyncio.wait_for(started.wait(), 5)
            async with page.expect_event("requestfailed", predicate=lambda req: req.url.endswith("/api/tasks")):
                await page.evaluate("workspaceTasks.close()")
            await page.evaluate("Promise.all([firstOpen, workspaceTasks.open({create: true, prompt: 'next'})])")
        finally:
            resume.set()
        self.assertEqual(await page.input_value("#task-prompt"), "next")
        self.assertEqual(await page.text_content("#task-error"), "")
        self.assertFalse(self.errors)
