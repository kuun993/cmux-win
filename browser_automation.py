"""Headless browser sessions scoped to the lifetime of the local cmux-win server."""

import asyncio
import base64
import itertools
import json
import logging
import re
import sys

from aiohttp import web

from browser_cli import TARGET_ACTIONS, VALUE_ACTIONS, checked_url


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
        self.ids = itertools.count(1)
        self.lock = asyncio.Lock()
        self.stopping = False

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
        # This endpoint executes arbitrary JavaScript inside the isolated browser.
        # Only accept direct CLI calls, including when the page itself is local.
        if (request.remote != "127.0.0.1" or request.headers.get("X-Cmux-Browser") != "1"
                or "Origin" in request.headers or "Sec-Fetch-Site" in request.headers
                or request.content_type != "application/json"):
            raise web.HTTPForbidden()
        try:
            data = await request.json()
            if not isinstance(data, dict):
                raise ValueError("Expected a JSON object.")
            result = await asyncio.wait_for(self.run(data), timeout=30)
            return web.json_response(result, dumps=lambda value: json.dumps(value, allow_nan=False))
        except asyncio.TimeoutError:
            return web.json_response({"error": "Browser command timed out."}, status=504)
        except Exception as exc:
            # Playwright's verbose call log can include typed form values.
            message = str(exc).partition("\n")[0] or "Browser command failed."
            return web.json_response({"error": message}, status=400)

    async def run(self, data):
        # Serialize lifecycle and actions so close cannot race an in-flight click.
        async with self.lock:
            if self.stopping:
                raise RuntimeError("cmux-win is stopping.")
            if self.browser and not self.browser.is_connected():
                await self.stop()
            try:
                return await self.command(data)
            finally:
                if not self.pages and self.driver:
                    await self.stop()

    async def command(self, data):
        action = data["action"]
        if action == "list":
            return {"surfaces": [{"surface": key, "url": page.url} for key, page in self.pages.items()]}
        if action == "open":
            checked_url(data["url"])
            await self.start()
            context = await self.browser.new_context(accept_downloads=False)
            try:
                page = await context.new_page()
                page.set_default_timeout(5000)
                page.set_default_navigation_timeout(15000)
                result = await navigate(page, "goto", data)
            except BaseException:
                await context.close()
                raise
            surface = f"surface:{next(self.ids)}"
            self.pages[surface] = page
            return {"surface": surface, **result}

        surface = data.get("surface", next(reversed(self.pages), None))
        if surface not in self.pages:
            raise ValueError("Unknown browser surface. Use 'browser open URL' or 'browser list'.")
        page = self.pages[surface]
        if action == "close":
            await page.context.close()
            del self.pages[surface]
            return {"surface": surface, "closed": True}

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
    app.on_shutdown.append(sessions.shutdown)
