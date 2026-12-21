"""Shared browser sessions scoped to the lifetime of the local cmux-win server."""

import asyncio
import base64
import json
import logging
import re
import secrets
import sys
from collections import deque
from dataclasses import dataclass, field

from aiohttp import web

from browser_cli import LOOPBACK, TARGET_ACTIONS, VALUE_ACTIONS, checked_url

CLI_ACTIONS = (*TARGET_ACTIONS, *VALUE_ACTIONS, "goto", "back", "forward", "reload", "press",
               "snapshot", "eval", "screenshot", "wait", "url")
VIEW_ACTIONS = ("list", "frame", "verify", "open", "close", "pause", "resume",
                "point", "key", "text", "wheel", "reload", "back", "forward")
VIEW_KEYS = ("Enter", "Escape", "Backspace", "Tab", "Delete", "ArrowLeft", "ArrowUp",
             "ArrowDown", "ArrowRight", "Home", "End", "PageDown", "PageUp", "Control+a", "Shift+Tab")


@dataclass
class Surface:
    page: object
    source: str
    workspace_id: str | None
    task_id: str | None
    profile_id: str | None
    http_status: int | None = None
    paused: bool = False
    generation: int = 0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    actions: deque = field(default_factory=lambda: deque(["open"], maxlen=5))

    def on_response(self, response):
        # Includes navigation by a link or form, not just explicit goto calls.
        if response.request.is_navigation_request() and response.frame == self.page.main_frame:
            self.http_status = response.status

    def info(self, surface):
        return {"surface": surface, "url": self.page.url, "source": self.source,
                "workspace_id": self.workspace_id, "task_id": self.task_id,
                "profile_id": self.profile_id, "http_status": self.http_status,
                "paused": self.paused, "busy": self.lock.locked(), "actions": list(self.actions)}


async def manual_input(page, action, data):
    if action == "text":
        text = data["text"]
        if not isinstance(text, str) or not 1 <= len(text) <= 8192:
            raise ValueError("请输入 1 至 8192 个字符")
        await page.keyboard.insert_text(text)
    elif action == "key":
        if data["key"] not in VIEW_KEYS:
            raise ValueError("不支持此按键")
        await page.keyboard.press(data["key"])
    else:
        x, y = data["x"], data["y"]
        size = page.viewport_size
        if not (0 <= x < size["width"] and 0 <= y < size["height"]):
            raise ValueError("请点击页面内的位置")
        if action == "point":
            await page.mouse.click(x, y)
        else:
            await page.mouse.move(x, y)
            await page.mouse.wheel(0, max(-2000, min(2000, int(data["delta"]))))


async def launch(driver):
    if sys.platform == "win32":
        try:
            return await driver.chromium.launch(channel="msedge", headless=True, chromium_sandbox=True)
        except Exception:
            # Edge may be missing or unavailable under a managed Windows account.
            pass
    try:
        return await driver.chromium.launch(headless=True, chromium_sandbox=sys.platform == "win32")
    except Exception as exc:
        raise RuntimeError("Cannot launch a browser. Install Microsoft Edge or run "
                           "'python -m playwright install chromium' as the cmux-win user.") from exc


class BrowserSessions:
    def __init__(self):
        self.driver = None
        self.browser = None
        self.pages = {}
        self.lock = asyncio.Lock()
        self.stopping = False
        self.changed = asyncio.Event()

    def notify(self):
        self.changed.set()
        self.changed = asyncio.Event()

    async def start(self):
        if self.browser is not None:
            return
        try:
            from playwright.async_api import Page, async_playwright
            if not hasattr(Page, "get_by_ref"):
                raise ImportError("This version of Playwright lacks page references.")
        except ImportError as exc:
            raise RuntimeError("Install 'python -m pip install playwright==1.66.1' "
                               "and restart cmux-win.") from exc
        self.driver = await async_playwright().start()
        self.browser = await launch(self.driver)

    async def stop(self):
        browser, driver = self.browser, self.driver
        self.browser = self.driver = None
        self.pages.clear()
        self.notify()
        try:
            if browser:
                await browser.close()
        finally:
            if driver:
                await driver.stop()

    async def shutdown(self, app):
        self.stopping = True
        try:
            await asyncio.wait_for(self.stop(), timeout=2)
        except Exception as exc:
            logging.getLogger(__name__).warning("Browser shutdown failed (%s)", type(exc).__name__)

    async def handle(self, request):
        # The general Playwright command set, including eval, is CLI-only.
        if (request.remote != "127.0.0.1" or request.headers.get("X-Cmux-Browser") != "1"
                or "Origin" in request.headers or "Sec-Fetch-Site" in request.headers
                or request.content_type != "application/json"):
            raise web.HTTPForbidden()
        return await self.dispatch(request, view=False)

    async def handle_view(self, request):
        # The desktop has its own restricted protocol. Check the actual listener
        # against Host as well as Origin (including the port), without trusting a proxy.
        port = request.transport.get_extra_info("sockname")[1]
        if (request.remote != "127.0.0.1" or request.host not in (f"127.0.0.1:{port}", f"localhost:{port}")
                or request.headers.get("Origin") != f"http://{request.host}"
                or request.headers.get("X-Cmux-View") != "1"
                or request.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin"
                or request.content_type != "application/json"):
            raise web.HTTPForbidden()
        return await self.dispatch(request, view=True)

    async def dispatch(self, request, *, view):
        try:
            data = await request.json()
            if not isinstance(data, dict):
                raise ValueError("Expected a JSON object.")
            if view and data.get("action") not in VIEW_ACTIONS:
                return web.json_response({"error": "不支持该操作"}, status=403)
            result = await asyncio.wait_for(self.run(data, view=view), timeout=30)
            return web.json_response(result, headers={"Cache-Control": "no-store"},
                                     dumps=lambda value: json.dumps(value, allow_nan=False))
        except asyncio.TimeoutError:
            return web.json_response({"error": "Browser command timed out."}, status=504)
        except Exception as exc:
            # Playwright's verbose call log can include typed form values.
            message = str(exc).partition("\n")[0] or "Browser command failed."
            return web.json_response({"error": message}, status=400)

    async def open_task(self, url, *, workspace_id, task_id):
        if checked_url(url).hostname not in LOOPBACK:
            raise ValueError("任务浏览器仅接受本机开发地址")
        return await asyncio.wait_for(self.open_page(
            {"url": url, "workspace_id": workspace_id, "task_id": task_id}, "task"), timeout=30)

    async def open_page(self, data, source):
        checked_url(data["url"])
        # Serialize context creation and disposal, never hold the lifecycle
        # lock during navigation. Stop can close a stalled page immediately.
        async with self.lock:
            if self.stopping:
                raise RuntimeError("cmux-win is stopping.")
            if self.browser and not self.browser.is_connected():
                await self.stop()
            context = None
            try:
                await self.start()
                context = await self.browser.new_context(accept_downloads=False)
                page = await context.new_page()
                page.set_default_timeout(5000)
                page.set_default_navigation_timeout(15000)
                # A stale view after a service restart must not target a reused ID.
                surface = f"surface:{secrets.randbits(48)}"
                entry = Surface(page, source, data.get("workspace_id"), data.get("task_id"), data.get("profile_id"))
                page.on("response", entry.on_response)
                self.pages[surface] = entry
                self.notify()
            except BaseException:
                if context:
                    await context.close()
                if not self.pages and self.driver:
                    await self.stop()
                raise
        try:
            async with entry.lock:
                result = await navigate(page, "goto", data)
                return {"surface": surface, **result}
        except BaseException:
            await self.close(surface)
            raise

    async def close(self, surface):
        async with self.lock:
            entry = self.pages.pop(surface, None)
            if entry:
                self.notify()
                try:
                    await entry.page.context.close()
                finally:
                    if not self.pages and self.driver:
                        await self.stop()
        return {"surface": surface, "closed": True}

    async def run(self, data, *, view=False):
        if self.stopping:
            raise RuntimeError("cmux-win is stopping.")
        action = data["action"]
        if action == "list":
            for key, entry in list(self.pages.items()):
                if entry.page.is_closed():
                    await self.close(key)
            # A bounded long poll makes short-lived CLI pages visible without
            # constantly querying an idle desktop. Regular lists never wait.
            if view and data.get("known") == list(self.pages):
                try:
                    await asyncio.wait_for(self.changed.wait(), timeout=10)
                except asyncio.TimeoutError:
                    pass
            return {"surfaces": [entry.info(key) for key, entry in self.pages.items()]}
        if action == "open":
            return await self.open_page(data, "desktop" if view else "cli")

        surface = data.get("surface")
        if not view and "surface" not in data:
            surface = next((key for key in reversed(self.pages) if self.pages[key].source == "cli"), None)
        if surface not in self.pages:
            raise ValueError("Unknown browser surface. Use 'browser open URL' or 'browser list'.")
        entry = self.pages[surface]
        page = entry.page
        if view:
            if action == "frame":
                jpeg = await page.screenshot(type="jpeg", quality=78, timeout=2500)
                return {**entry.info(surface), "jpeg": base64.b64encode(jpeg).decode("ascii")}
            if action == "verify":
                return {**entry.info(surface), **await metadata(page)}
            if action == "close":
                return await self.close(surface)
            if action in ("pause", "resume"):
                entry.paused = action == "pause"
                entry.generation += 1
                return entry.info(surface)

        # A change of control invalidates queued actions. An in-flight action
        # may finish, but no two inputs are applied concurrently on one page.
        generation = entry.generation
        if view != entry.paused:
            raise ValueError("请先人工接管" if view else "Automation paused by the user.")
        async with entry.lock:
            if self.pages.get(surface) is not entry or generation != entry.generation:
                raise ValueError("Browser surface closed or control changed.")
            if action == "close":
                return await self.close(surface)
            if view and action in ("point", "key", "text", "wheel"):
                await manual_input(page, action, data)
                return {"surface": surface}
            if action not in CLI_ACTIONS:
                raise ValueError("Unknown browser action.")
            entry.actions.append(action)
            if action == "goto":
                entry.profile_id = data.get("profile_id")
            return await self.command(page, surface, action, data)

    async def command(self, page, surface, action, data):
        result = {"surface": surface}
        if action in ("goto", "reload", "back", "forward"):
            result.update(await navigate(page, action, data))
        elif action == "snapshot":
            result.update(await metadata(page))
            result["snapshot"] = await page.aria_snapshot(mode="ai")
        elif action in TARGET_ACTIONS:
            await getattr(locator(page, data["target"]), action)()
        elif action in VALUE_ACTIONS:
            method = {"fill": "fill", "type": "press_sequentially", "select": "select_option"}[action]
            await getattr(locator(page, data["target"]), method)(data["value"])
        elif action == "press":
            await page.keyboard.press(data["key"])
        elif action == "wait":
            if data.get("target"):
                await locator(page, data["target"]).wait_for(state="visible")
            elif data.get("text"):
                await page.get_by_text(data["text"]).first.wait_for(state="visible")
            else:
                await page.wait_for_load_state()
        elif action == "eval":
            result["result"] = await page.evaluate(data["expression"])
        elif action == "screenshot":
            png = await page.screenshot(type="png", full_page=bool(data.get("full_page")))
            result["png"] = base64.b64encode(png).decode("ascii")
        elif action != "url":
            raise ValueError("Unknown browser action.")
        result["url"] = page.url
        return result


def locator(page, target):
    if re.fullmatch(r"@(?:f\d+)?e\d+", target):
        return page.get_by_ref(target[1:])
    return page.locator(target)


async def metadata(page):
    return {"url": page.url, "title": await page.title(), "ready_state": await page.evaluate("document.readyState")}


async def navigate(page, action, data):
    if action == "goto":
        response = await page.goto(checked_url(data["url"]).geturl())
    else:
        method = {"reload": page.reload, "back": page.go_back, "forward": page.go_forward}[action]
        response = await method()
    if response and response.status >= 400:
        raise ValueError(f"Navigation failed with HTTP {response.status}.")
    return {**await metadata(page), "http_status": response.status if response else None}


def register(app):
    sessions = BrowserSessions()
    app.router.add_post("/api/browser", sessions.handle)
    app.router.add_post("/api/browser/view", sessions.handle_view)
    app.on_shutdown.append(sessions.shutdown)
    return sessions
