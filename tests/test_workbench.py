import asyncio
import json
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
import workbench
from remote_profiles import RemoteProfile

with patch.dict(sys.modules, winpty=types.SimpleNamespace(PtyProcess=None)):
    import server


class Helpers(unittest.TestCase):
    def test_wsl_distro_names_and_directory(self):
        self.assertEqual(workbench.distribution_names(" Ubuntu 24.04 \r\n Debian\r\n".encode("utf-16le")),
                         ["Ubuntu 24.04", "Debian"])
        with patch.object(server, "resolve_shell_exe", return_value="wsl.exe"):
            spec = server.terminal_spec("shell", shell_profile="wsl", wsl_distro="Ubuntu 24.04",
                                        local_cwd=r"C:\Users\Work Space")
            self.assertEqual(server.argv_from_spec(spec), [
                "wsl.exe", "--distribution", "Ubuntu 24.04", "--cd", "/mnt/c/Users/Work Space"])
            self.assertEqual(server.terminal_to_tab_spec(server.Terminal(spec, "w"))["wsl_distro"], "Ubuntu 24.04")
            for bad in ("--help", "a\nb", "dist/../../", " "):
                with self.assertRaises(ValueError):
                    server.terminal_spec("shell", shell_profile="wsl", wsl_distro=bad)

    def test_history_is_bounded_and_passive(self):
        raw = b"x" * 100000 + b"\x1b[2J\x1b]52;c;payload\a\x1b[31mred\x1b[0m\r\n"
        saved = workbench.plain_history(raw)
        self.assertNotIn("payload", saved)
        self.assertNotIn("\x1b", saved)
        self.assertIn("red", saved)
        self.assertLessEqual(len(saved), 32768)

    def test_detect_only_explicit_loopback_addresses_across_chunks(self):
        scanner = workbench.PreviewHints()
        self.assertFalse(scanner.observe(b"dev server: \x1b[36mhttp://local"))
        self.assertTrue(scanner.observe(b"host:5173/demo\x1b[0m\n"))
        self.assertFalse(scanner.observe(b"http://localhost:5173/ http://example.com:8080/ localhost:88888\n"))
        self.assertTrue(scanner.observe(b"https://127.0.0.1:9090\n"))
        self.assertEqual(scanner.urls, ["http://localhost:5173", "https://localhost:9090"])
        self.assertFalse(scanner.observe(b"https://notlocalhost:4000\n"))
        self.assertTrue(scanner.observe(b"listening on 0.0.0.0:8000\n"))

    def test_helper_path_without_query_or_fragment(self):
        scanner = workbench.PreviewHints()
        scanner.observe(b"[cmux preview] http://localhost:8123/demo?test=1#details\n")
        self.assertEqual(scanner.urls, ["http://localhost:8123/demo"])

    def test_invalid_nested_state_cannot_replace_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            good = {"workspaces": [{"id": "w"}]}
            path.with_suffix(".backup").write_text(json.dumps(good))
            path.write_text(json.dumps({"workspaces": [{"id": "w", "layout": {"type":"leaf", "tabs":7}}]}))
            self.assertEqual(workbench.read_snapshot(path), (good, True))
            workbench.save_snapshot(path, {"workspaces": []})
            self.assertEqual(json.loads(path.with_suffix(".backup").read_text()), good)

    @unittest.skipIf(sys.platform == "win32", "POSIX guest")
    def test_managed_ssh_bootstrap_scoped_to_user_home_and_idempotent(self):
        profile = RemoteProfile.parse(dict(id="fixture", name="Box", ssh_target="fixture", integration=True))
        with tempfile.TemporaryDirectory() as home:
            root = Path(home)
            shell = root / "fake-shell"
            shell.write_text('#!/bin/sh\ncmux browser open http://localhost:7821/test\ncmux notify "build done"\n')
            shell.chmod(0o700)
            for _ in range(2):
                argv = profile.ssh(cwd=str(root))
                res = subprocess.run(["/bin/sh", "-c", argv[-1]], check=True, capture_output=True,
                                     env=dict(HOME=home, SHELL=str(shell), PATH="/usr/bin:/bin"))
                self.assertIn(b"localhost:7821", res.stdout)
                self.assertIn(b"build done", res.stdout)
            self.assertFalse((root / ".profile").exists())

    def test_snapshots_recover_without_replaying_commands(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            with patch.multiple(server, STATE_FILE=path, WORKSPACES=[], TERMINALS={}, RESTORE_SESSIONS=True,
                                NOTIFICATIONS=[], ACTIVE_WORKSPACE=None, CFG=dict(server.CFG, restore_history=True)):
                t = server.Terminal({"kind": "task", "title": "demo", "_argv": ["test-only"]}, "ws")
                t.buffer.extend(b"\x1b[2Jhello")
                server.TERMINALS[t.id] = t
                server.WORKSPACES.append(dict(id="ws", layout=server.leaf(t.id)))
                with patch("workbench.protect", side_effect=lambda data, decrypt=False: data[::-1]):
                    server.save_state()
                    server.save_state()
                    self.assertNotIn("test-only", path.read_text())
                    self.assertNotIn("hello", path.read_text())
                    path.write_text("{broken")
                    server.TERMINALS.clear()
                    server.load_state(None)
                restored = server.TERMINALS[t.id]
                self.assertIn(b"hello", restored.buffer)
                self.assertNotIn(b"\x1b", restored.buffer)
                self.assertEqual(restored.state, "paused")
                self.assertFalse(restored.alive)

    @unittest.skipUnless(sys.platform == "win32", "Windows DPAPI")
    def test_user_bound_scrollback(self):
        encrypted = workbench.encode_history(b"safe text")
        self.assertTrue(encrypted)
        self.assertIn(b"safe text", workbench.decode_history(encrypted))
        self.assertEqual(workbench.decode_history("invalid!"), b"")


class Api(unittest.IsolatedAsyncioTestCase):
    async def test_diagnostics_and_desktop_boundary(self):
        app = web.Application(middlewares=[server.local_origin])
        workbench.register(app, server)
        async with TestClient(TestServer(app)) as client:
            response = await client.get("/api/doctor")
            self.assertEqual(response.status, 200)
            data = await response.json()
            self.assertIn("wsl_distros", data)
            self.assertIn("ssh", {x["id"] for x in data["checks"]})
            self.assertNotIn("token_file", json.dumps(data))
            blocked = await client.get("/api/doctor", headers={"Host": "unrelated.invalid"})
            self.assertEqual(blocked.status, 403)

    async def test_folder_open_never_injects_a_command_and_keeps_spaces(self):
        with tempfile.TemporaryDirectory(prefix="a b ") as folder:
            app = web.Application()
            app.router.add_post("/workspaces", server.api_workspaces)
            with patch.multiple(server, TERMINALS={}, WORKSPACES=[], ACTIVE_WORKSPACE=None), \
                    patch.object(server, "save_state"), patch.object(server.Terminal, "start"):
                async with TestClient(TestServer(app)) as client:
                    data = {"kind": "shell", "shell_profile": "cmd", "local_cwd": folder}
                    r = await client.post("/workspaces", json=data)
                    spec = (await r.json())["terminal"]["spec"]
                    self.assertEqual(spec["local_cwd"], str(Path(folder).resolve()))
                    self.assertNotIn("command", spec)
                    data["local_cwd"] = "relative"
                    self.assertEqual((await client.post("/workspaces", json=data)).status, 400)
