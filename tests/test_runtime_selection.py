import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import launch
import server


class WindowTests(unittest.TestCase):
    def setUp(self):
        app = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.multiple(launch, APP_DIR=app, DATA_DIR=app))
        self.enterContext(patch.dict(os.environ, CMUX_WIN_WINDOW="auto", CMUX_WIN_NO_OPEN=""))
        self.run_host = self.enterContext(patch.object(subprocess, "run"))
        self.host = app / "cmux-desktop-host.exe"
        self.host.touch()

    def test_installed_host_is_given_only_the_versioned_loopback_page(self):
        launch.open_window()
        self.run_host.assert_called_once_with(
            [str(self.host), f"{launch.BASE}/?v={launch.VERSION}"], cwd=launch.APP_DIR, check=True)

    def test_failed_automatic_launch_uses_legacy_window_explicit_tauri_does_not(self):
        self.run_host.side_effect = subprocess.CalledProcessError(1, "host")
        webview = Mock()
        with patch.dict('sys.modules', desktop=webview), patch('sys.path', list(sys.path)):
            launch.open_window()
            webview.run.assert_called_once()
            os.environ["CMUX_WIN_WINDOW"] = "tauri"
            with self.assertRaises(subprocess.CalledProcessError):
                launch.open_window()

    def test_edge_and_no_open_do_not_launch_tauri(self):
        with patch.object(launch, "open_edge") as edge:
            os.environ["CMUX_WIN_WINDOW"] = "edge"
            launch.open_window()
            os.environ["CMUX_WIN_NO_OPEN"] = "1"
            launch.open_window()
            edge.assert_called_once()
        self.run_host.assert_not_called()


class SourceBuildTests(unittest.IsolatedAsyncioTestCase):
    async def test_incomplete_checkout_shows_build_instructions(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(server, "STATIC_DIR", Path(temp)):
            reply = await server.index(None)
            self.assertEqual(reply.status, 503)
            self.assertIn("npm run build", reply.text)
