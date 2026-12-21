"""Browser-to-service smoke tests, no shared desktop data or real Agent accounts."""
import asyncio
import json
import os
import queue
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp.test_utils import TestServer
import launch
import updates
import cli

with patch.dict(sys.modules, winpty=types.SimpleNamespace(PtyProcess=None)):
    import server


class DesktopCommands(unittest.TestCase):
    def test_cli_uses_folder_as_data(self):
        with patch.object(cli, "req", return_value={"workspace": {"id":"ws"}, "terminal": {"id":"t"}}) as req:
            with patch.object(sys, "argv", ["cli", "new", "wsl", "Debian", "/home/test (2)"]):
                cli.main()
            self.assertEqual(req.call_args.args[2], dict(kind="shell", shell_profile="wsl",
                                                         wsl_distro="Debian", local_cwd="/home/test (2)"))

    def test_explorer_requests_workspace_with_canonical_directory(self):
        with tempfile.TemporaryDirectory(prefix="folder & space") as tmp, patch("launch.local_json") as post:
            launch.open_folder(tmp)
            args = post.call_args.args
            self.assertEqual(args[0], "/api/workspaces")
            self.assertEqual(args[1]["local_cwd"], str(Path(tmp).resolve()))
            self.assertNotIn("command", args[1])
            with self.assertRaises(ValueError):
                launch.open_folder(str(Path(tmp, "missing")))

    def test_switch_back_keeps_data_and_turns_off_auto_update(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            bin_dir.mkdir()
            marker = bin_dir / "current.txt"
            marker.write_text("1.4.0")
            previous = bin_dir / "previous.txt"
            enabled = root / "auto-update.enabled"
            enabled.touch()
            with patch.multiple(updates, CURRENT=marker, ENABLED=enabled, VERSION="1.4.0", PUBLIC_KEY="a"*64):
                for invalid in ("../1.2.3", "1.4.0", "2.0.0", "1.3.0"):
                    previous.write_text(invalid)
                    with self.assertRaises(ValueError):
                        updates.rollback()
                self.assertEqual(marker.read_text(), "1.4.0")
                old = root / "1.3.0"
                old.mkdir()
                for name in ("python.exe", "launch.py", "server.py"):
                    (old / name).touch()
                (old / "installed.json").write_text(json.dumps({"version":"1.3.0", "public_key":"b"*64}))
                with self.assertRaises(ValueError):
                    updates.rollback()
                (old / "installed.json").write_text(json.dumps({"version":"1.3.0", "public_key":"a"*64}))
                updates.rollback()
                self.assertEqual(marker.read_text().strip(), "1.3.0")
                self.assertFalse(enabled.exists())


class FixturePty:
    def __init__(self, argv, **kwargs):
        self.q = queue.Queue()
        self.q.put("App ready http://localhost:4321/\r\n")

    def read(self, n):
        return self.q.get()

    def terminate(self, force):
        self.q.put(None)

    def setwinsize(self, rows, cols):
        pass


@unittest.skipUnless(os.environ.get("CMUX_WIN_BROWSER_TEST") == "1", "requires Playwright")
class StudioTests(unittest.IsolatedAsyncioTestCase):
    async def test_onboarding_and_diagnostics_launch_real_workspace(self):
        from playwright.async_api import async_playwright

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        fake = types.SimpleNamespace(spawn=FixturePty)
        self.enterContext(patch.multiple(
            server, TERMINALS={}, WORKSPACES=[], NOTIFICATIONS=[], ACTIVE_WORKSPACE=None,
            CFG=dict(server.CFG, profiles=[], active_profile="default", shell_profile="cmd"),
            DATA_DIR=root, PROXY_PORT=0, REMOTE_HOST="127.0.0.1", REMOTE_PORT=1,
            STATE_FILE=root / "state.json", TOKEN_FILE=root / "missing", READY_FILE=root / "server.ready",
            TEMPLATES_FILE=root / "templates.json", CONFIG_FILE=root / "config.json",
            SHELL_PROFILE="cmd", PtyProcess=fake, resolve_shell_exe=lambda pid: pid))
        with patch.object(server.web, "run_app") as run:
            server.main()
        async with TestServer(run.call_args.args[0]) as service, async_playwright() as pw:
            browser = await pw.chromium.launch()
            try:
                page = await browser.new_page(viewport={"width": 1280, "height": 780})
                errors = []
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.set_default_timeout(6000)
                await page.goto(str(service.make_url("/")))
                await page.locator("#first-run [data-tool=project]").wait_for()
                if os.environ.get("CMUX_UI_CAPTURE"):
                    await page.screenshot(path=os.environ["CMUX_UI_CAPTURE"] + "/home.png")
                await page.locator("#first-run [data-tool=doctor]").click()
                await page.locator("#studio-checks .ready").first.wait_for()
                await page.keyboard.press("Escape")
                await page.locator("#first-run [data-tool=project]").click()
                await page.locator("#studio-shell").select_option("cmd")
                await page.locator("#studio-path").fill(str(root))
                await page.locator("#studio-submit").click()
                await page.get_by_text("localhost:4321", exact=True).first.wait_for()
                self.assertEqual(len(server.TERMINALS), 1)
                self.assertTrue(await page.evaluate('''() => {
                    const previous = statusInfo;
                    try {
                        statusInfo = {active_profile: 'dev', profiles: [{id: 'dev', files_host:'unused.invalid', ssh_target:'dev'}]};
                        return focusedTerminalId && !focusedProfileId() &&
                               preferredKind(state.terminals[focusedTerminalId]) === 'shell';
                    } finally { statusInfo = previous; }
                }'''))
                await page.set_viewport_size({"width": 820, "height": 540})
                await page.locator("[data-tool=files]").click()
                await page.locator("#workspace-files[open]").wait_for()
                await page.keyboard.press("Escape")
                await page.locator("[data-tool=tasks]").click()
                await page.locator("#task-heading").wait_for()
                self.assertFalse(errors, errors)
                if os.environ.get("CMUX_UI_CAPTURE"):
                    await page.screenshot(path=os.environ["CMUX_UI_CAPTURE"] + "/tasks.png")
            finally:
                await browser.close()
