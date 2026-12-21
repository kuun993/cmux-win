"""Exercise the native Windows process boundary without a Codex account."""

import asyncio
import sys
import unittest


@unittest.skipUnless(sys.platform == "win32", "requires the Windows terminal runtime")
class WindowsPtyTests(unittest.IsolatedAsyncioTestCase):
    async def test_cmd_evaluates_input_and_returns_output(self):
        from server import Terminal, terminal_spec

        term = Terminal(terminal_spec("shell", shell_profile="cmd"), "smoke")
        self.addCleanup(term.close)
        term.start(asyncio.get_running_loop())

        # The literal command can be echoed even when the shell never runs.
        # Only CMD can expand the variable set by Terminal.start.
        term.write("echo CMUX_REPLIED_%CMUX_WIN%\r")
        async with asyncio.timeout(20):
            while b"CMUX_REPLIED_1" not in term.buffer:
                self.assertTrue(term.alive, "CMD exited before returning its output")
                await asyncio.sleep(0.05)

    async def test_connection_loss_exit_code_triggers_retry_on_windows(self):
        from unittest.mock import patch
        import server

        profile = {"name": "Fixture", "id": "fixture", "ssh_target": "fixture"}
        with (patch.dict(server.CFG, profiles=[profile]),
              patch.object(server, "argv_from_spec", return_value=["cmd.exe", "/d", "/c", "exit 255"]),
              patch.object(server, "RECONNECT_DELAYS", (30,))):
            term = server.Terminal(server.terminal_spec("ssh", profile_id="fixture"), "smoke")
            try:
                term.start(asyncio.get_running_loop())
                async with asyncio.timeout(20):
                    while term.state != "reconnecting":
                        self.assertNotEqual(term.state, "exited", "PTY lost the transport exit status")
                        await asyncio.sleep(.05)
                self.assertFalse(term.alive)
            finally:
                term.close()
