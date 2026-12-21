"""Real Git, native PTYs and the desktop service on a temporary loopback port."""
import asyncio
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from aiohttp.test_utils import TestServer
import pty_backend
import server
from windows.soak import exercise

target = Path(os.environ.get('CARGO_TARGET_DIR', 'native/pty/target'))
binary = target / 'debug' / pty_backend._HELPER.name


@unittest.skipUnless(binary.is_file(), 'build the debug PTY helper first')
class NativeWorkspaces(unittest.IsolatedAsyncioTestCase):
    async def test_twenty_independent_native_pty_worktrees(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.multiple(
            server, TERMINALS={}, WORKSPACES=[], NOTIFICATIONS=[], ACTIVE_WORKSPACE=None,
            CFG=dict(server.CFG, active_profile="default", profiles=[]), DATA_DIR=root,
            PROXY_PORT=0, STATE_FILE=root / "state.json", TOKEN_FILE=root / "absent",
            READY_FILE=root / "server.ready", CONFIG_FILE=root / "config.json"))
        self.enterContext(patch.object(pty_backend, "_HELPER", binary.resolve()))
        self.enterContext(patch.dict(os.environ, CMUX_WIN_PTY='rust'))
        with patch.object(server.web, "run_app") as run:
            server.main()
        async with TestServer(run.call_args.args[0]) as service:
            result = await asyncio.to_thread(exercise, service.port)
            self.assertEqual(result['alive'], 20)
            self.assertFalse(server.TERMINALS)
            self.assertFalse(server.WORKSPACES)
