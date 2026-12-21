"""Native PTY contract tests. Build native/pty first or stage the sibling binary."""
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import Mock, patch

import pty_backend
from pty_backend import PtyProcess


def built_helper():
    sibling = pty_backend._HELPER
    target = Path(os.environ.get("CARGO_TARGET_DIR", sibling.parent / "native/pty/target"))
    for candidate in (sibling, target / "release" / sibling.name, target / "debug" / sibling.name):
        if candidate.is_file():
            return candidate.resolve()
    return None


HELPER = built_helper()


class BackendSelectionTests(unittest.TestCase):
    def test_winpty_fallback_and_explicit_overrides(self):
        winpty = types.SimpleNamespace(PtyProcess=Mock())
        self.enterContext(patch.dict(sys.modules, winpty=winpty))
        self.enterContext(patch.dict(os.environ, CMUX_WIN_PTY=""))
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(pty_backend, "_HELPER", root / "missing.exe"))
        kwargs = dict(cwd=".", env={"TERM": "test"}, dimensions=(35, 120))
        self.assertIs(PtyProcess.spawn(["shell"], **kwargs), winpty.PtyProcess.spawn.return_value)
        winpty.PtyProcess.spawn.assert_called_once_with(["shell"], **kwargs)
        os.environ["CMUX_WIN_PTY"] = "rust"
        with self.assertRaises(FileNotFoundError):
            PtyProcess.spawn(["shell"])
        os.environ["CMUX_WIN_PTY"] = "winpty"
        with patch.object(pty_backend, "_HELPER", Path(sys.executable)):
            self.assertIs(PtyProcess.spawn(["shell"]), winpty.PtyProcess.spawn.return_value)
        os.environ["CMUX_WIN_PTY"] = "unknown"
        with self.assertRaises(ValueError):
            PtyProcess.spawn(["shell"])


@unittest.skipUnless(HELPER or os.environ.get("CMUX_WIN_PTY") == "rust", "build native/pty first")
class NativePtyTests(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(HELPER, "CMUX_WIN_PTY=rust requires the native helper")
        self.enterContext(patch.object(pty_backend, "_HELPER", HELPER))
        self.enterContext(patch.dict(os.environ, CMUX_WIN_PTY="rust"))

    def spawn(self, script, *args, cwd=None):
        self.pty = PtyProcess.spawn(
            [sys.executable, "-u", "-c", script, *args],
            env=dict(os.environ, CMUX_PTY_TEST="环境"), cwd=cwd,
            dimensions=(31, 120),
        )
        self.addCleanup(self.pty.terminate, force=True)
        timer = threading.Timer(15, self.pty.terminate, kwargs={"force": True})
        timer.daemon = True
        timer.start()
        self.addCleanup(timer.cancel)
        self.assertGreater(self.pty.pid, 0)
        self.assertEqual(self.pty._proc.args, [HELPER])

    def collect(self, marker=None):
        data = bytearray()
        while marker is None or marker not in data:
            chunk = self.pty.read(4096)
            if not chunk:
                break
            data.extend(chunk)
        if marker:
            self.assertIn(marker, data)
        return bytes(data)

    def test_default_native_terminal_argv_cwd_env_utf8_and_resize(self):
        os.environ.pop("CMUX_WIN_PTY")
        root = Path(self.enterContext(tempfile.TemporaryDirectory())) / "测试 空格"
        root.mkdir()
        self.spawn("""
import os, sys
assert sys.stdin.isatty() and sys.stdout.isatty()
assert os.path.basename(os.getcwd()) == '测试 空格'
assert os.environ['CMUX_PTY_TEST'] == '环境'
assert sys.argv[1:] == ['a "quoted" argument', '中文', '']
def report():
    cols, rows = os.get_terminal_size()
    print(f'SIZE_{rows}_{cols}')
report()
print('REPLY_' + input().encode().hex())
report()
""", 'a "quoted" argument', '中文', '', cwd=root)
        self.collect(b"SIZE_31_120")
        self.pty.setwinsize(40, 100)
        self.pty.write("你好 world\r")
        tail = self.collect()
        self.assertIn(b"REPLY_" + "你好 world".encode().hex().encode(), tail)
        self.assertIn(b"SIZE_40_100", tail)
        self.assertEqual(self.pty.exitstatus, 0)

    def test_drains_output_before_exposing_ssh_disconnect_status(self):
        self.spawn("""
import sys
for _ in range(2048):
    print('x' * 80)
print('OUTPUT_DRAINED')
sys.exit(255)
""")
        output = self.collect()
        self.assertIn(b"OUTPUT_DRAINED", output)
        if os.name != "nt":
            self.assertEqual(output.count(b"x"), 2048 * 80)
        self.assertEqual(self.pty.exitstatus, 255)
        self.assertEqual(self.pty.read(1), b"")

    def test_failed_launch_is_synchronous_and_keeps_arguments_private(self):
        with self.assertRaises(OSError) as caught:
            PtyProcess.spawn(["cmux-fixture-does-not-exist-913481.exe", "private-argument"])
        self.assertNotIn("private-argument", str(caught.exception))

    def test_helper_stdin_eof_stops_child(self):
        self.spawn("import time; print('STARTED'); time.sleep(60)")
        self.collect(b"STARTED")
        self.pty._proc.stdin.close()
        self.collect()
        self.assertNotEqual(self.pty.exitstatus, 0)

    def test_force_close_releases_child_and_blocked_writer(self):
        # The bound socket detects an orphaned child on both Windows and Unix.
        self.spawn("""
import socket
s = socket.socket()
s.bind(('127.0.0.1', 0))
print(f'BOUND_{s.getsockname()[1]}_READY')
while True:
    print('x' * 512)
""")
        output = self.collect(b"_READY")
        port = int(output.split(b"BOUND_")[1].split(b"_READY")[0])

        def paste():
            try:
                self.pty.write("x" * (4 * 1024 * 1024))
            except (OSError, ValueError):
                pass  # Closing the helper interrupts a pending pipe write.

        worker = threading.Thread(target=paste, daemon=True)
        worker.start()
        worker.join(.1)
        self.pty.terminate(force=True)
        worker.join(3)
        self.assertFalse(worker.is_alive(), "input pipe is still blocked")
        self.assertIsNotNone(self.pty.exitstatus)
        deadline = time.monotonic() + 3
        with socket.socket() as probe:
            while True:
                try:
                    probe.bind(("127.0.0.1", port))
                    break
                except OSError:
                    if time.monotonic() > deadline:
                        self.fail("terminal child still owns its socket")
                    time.sleep(.05)
