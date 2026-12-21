import asyncio
import json
import queue
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp import ClientSession, WSServerHandshakeError, web
from aiohttp.test_utils import TestClient, TestServer

with patch.dict(sys.modules, winpty=types.SimpleNamespace(PtyProcess=None)):
    import server


class FakePty:
    """Only replace the Windows process boundary. Never run a saved command."""

    def __init__(self, argv, env):
        self.argv = argv
        self.env = env
        self.output = queue.Queue()
        self.closed = False

    def read(self, size):
        return self.output.get()

    def terminate(self, force):
        self.closed = True
        self.output.put(None)


class RestoreTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.loop = asyncio.get_running_loop()
        self.processes = []
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.enterContext(patch.multiple(
            server, TERMINALS={}, WORKSPACES=[], NOTIFICATIONS=[], ACTIVE_WORKSPACE=None,
            STATE_FILE=root / "state.json", TOKEN_FILE=root / "test-token",
            RESTORE_SESSIONS=True, PROXY_PORT=0, PROXY_BIND_ERROR=None, REMOTE_HOST="127.0.0.1",
            REMOTE_INGRESS_HOST="codex.test", REMOTE_PORT=0,
            find_codex_argv=lambda: ["codex"], resolve_shell_exe=lambda pid: pid,
            PtyProcess=types.SimpleNamespace(spawn=self.spawn),
        ))
        self.addCleanup(self.close_all)

    def spawn(self, argv, *, cwd, env, dimensions):
        if argv[0] == "wsl":
            raise OSError("WSL unavailable")
        process = FakePty(argv, env)
        self.processes.append(process)
        return process

    def close_all(self):
        for process in self.processes:
            if not process.closed:
                process.terminate(force=True)

    def restart(self):
        server.save_state()
        self.close_all()
        server.TERMINALS.clear()
        server.WORKSPACES.clear()
        server.ACTIVE_WORKSPACE = None
        server.load_state(self.loop)

    async def test_custom_command_requires_an_explicit_single_start_after_restore(self):
        ws, term = server.create_workspace("custom", command="echo once", loop=self.loop)
        self.restart()
        self.assertEqual(len(self.processes), 1)
        restored = server.TERMINALS[term.id]
        self.assertEqual(restored.state, "paused")
        self.assertFalse(restored.alive)
        self.assertEqual(server.WORKSPACES[0]["layout"], ws["layout"])
        app = web.Application()
        app.router.add_route("*", "/api/terminals/{tid}/{action}", server.api_terminal_action)
        async with TestClient(TestServer(app)) as client:
            path = f"/api/terminals/{term.id}/start"
            self.assertEqual((await client.get(path)).status, 405)
            send = f"/api/terminals/{term.id}/input"
            self.assertEqual((await client.post(send, json={"data": "text"})).status, 409)
            self.assertEqual((await client.post(f"/api/terminals/{term.id}/restart")).status, 409)
            self.assertEqual((await client.post(path)).status, 200)
            self.assertEqual((await client.post(path)).status, 409)
        self.assertEqual(len(self.processes), 2)
        self.assertEqual(self.processes[-1].argv[-1], "echo once")

    async def test_failed_split_and_template_do_not_leave_processes_or_phantom_tabs(self):
        ws, original = server.create_workspace("shell", shell_profile="cmd", loop=self.loop)
        with self.assertRaises(OSError):
            server.split_pane(ws, None, "col", "shell", loop=self.loop, shell_profile="wsl")
        template = {"layout": {"type": "split",
                               "a": {"type": "leaf", "tabs": [{"kind": "codex"}]},
                               "b": {"type": "leaf", "tabs": [{"kind": "shell", "shell_profile": "wsl"}]}}}
        with self.assertRaises(OSError):
            server.create_workspace_from_template(template, "/work", self.loop)
        self.assertEqual(list(server.TERMINALS), [original.id])
        self.assertEqual(server.WORKSPACES, [ws])
        self.assertEqual(ws["layout"]["tabs"], [original.id])
        self.assertEqual([p for p in self.processes if not p.closed], [original.pty])

    async def test_bad_template_is_validated_before_running_any_command(self):
        template = {"layout": {"type": "leaf", "tabs": [
            {"kind": "custom", "command": "echo once"},
            {"kind": "invalid"},
        ]}}
        with self.assertRaises(ValueError):
            server.create_workspace_from_template(template, "/work", self.loop)
        self.assertEqual(self.processes, [])
        self.assertFalse(server.TERMINALS)
        self.assertFalse(server.WORKSPACES)

    async def test_late_exit_cannot_overwrite_a_failed_restart(self):
        _, term = server.create_workspace("shell", shell_profile="cmd", loop=self.loop)
        old_queue = term.queue
        term.close()
        term.state = "failed"
        await old_queue.put(None)
        await asyncio.sleep(0)
        self.assertEqual(term.state, "failed")

    async def test_failed_restore_preserves_tab_for_retry_and_active_workspace(self):
        server.create_workspace("shell", shell_profile="cmd", loop=self.loop)
        ws, t = server.create_workspace("shell", shell_profile="cmd", loop=self.loop)
        t.spec["shell_profile"] = "wsl"
        server.ACTIVE_WORKSPACE = ws["id"]
        self.restart()
        self.assertEqual(server.ACTIVE_WORKSPACE, ws["id"])
        self.assertEqual(server.WORKSPACES[1]["layout"]["tabs"], [t.id])
        self.assertFalse(server.TERMINALS[t.id].alive)
        self.assertEqual(server.TERMINALS[t.id].state, "failed")
        restored = server.TERMINALS[t.id]
        restored.spec["shell_profile"] = "cmd"
        app = web.Application()
        app.router.add_post("/api/terminals/{tid}/{action}", server.api_terminal_action)
        async with TestClient(TestServer(app)) as client:
            response = await client.post(f"/api/terminals/{t.id}/start")
            self.assertEqual(response.status, 200)
            self.assertTrue(restored.alive)
            self.assertEqual(restored.state_detail, "")

    async def test_missing_or_invalid_session_id_uses_picker_never_last(self):
        _, t = server.create_workspace("codex", "/work", loop=self.loop)
        self.assertNotIn("resume", t.pty.argv)
        for bad_id in (None, "--last", "not-a-session"):
            with self.subTest(bad_id=bad_id):
                if bad_id:
                    server.TERMINALS[t.id].spec["thread_id"] = bad_id
                self.restart()
                argv = server.TERMINALS[t.id].pty.argv
                self.assertIn("resume", argv)
                self.assertNotIn("--last", argv)
                self.assertNotIn("not-a-session", argv)
                self.assertEqual(argv[argv.index("-C") + 1], "/work")

    async def test_empty_tab_reopens_without_resuming_an_unsaved_thread(self):
        _, t = server.create_workspace("codex", "/work", loop=self.loop)
        t.spec.update(thread_id="019c6e27-e55b-73d1-87d8-4e01f1f75043", thread_empty=True)
        self.restart()
        self.assertNotIn("resume", server.TERMINALS[t.id].pty.argv)

    async def test_busy_proxy_port_does_not_block_local_shells(self):
        async with TestServer(web.Application()) as busy:
            with patch.object(server, "PROXY_PORT", busy.port):
                proxy = server.ProxyServer()
                self.addAsyncCleanup(proxy.close)
                await proxy.start()
                _, term = server.create_workspace("shell", shell_profile="cmd", loop=self.loop)
                self.assertTrue(term.alive)
                with self.assertRaisesRegex(RuntimeError, str(busy.port)):
                    server.create_workspace("codex", "/work", loop=self.loop)
                self.assertEqual(list(server.TERMINALS), [term.id])

    async def test_upstream_handshake_failure_reports_original_status(self):
        async def offline(request):
            raise web.HTTPServiceUnavailable()

        remote = web.Application()
        remote.router.add_get("/", offline)
        async with TestServer(remote) as target, ClientSession() as client:
            server.REMOTE_PORT = target.port
            proxy = server.ProxyServer()
            self.addAsyncCleanup(proxy.close)
            await proxy.start()
            port = proxy.runner.addresses[0][1]
            with self.assertRaises(WSServerHandshakeError) as error:
                await client.ws_connect(f"ws://127.0.0.1:{port}")
            self.assertEqual(error.exception.status, 503)

    async def test_same_directory_sessions_survive_restart_without_leaking_into_templates(self):
        ids = ["019c6e27-e55b-73d1-87d8-4e01f1f75043", "019c7714-3b77-74d1-9866-e1f484aae2ab"]
        received = []

        async def upstream(request):
            received.append((request.host, request.headers.get("Authorization")))
            sock = web.WebSocketResponse()
            await sock.prepare(request)
            async for msg in sock:
                if msg.type == web.WSMsgType.BINARY:
                    await sock.send_bytes(msg.data)
                    continue
                rpc = msg.json()
                # Unrelated thread activity must not change this tab's selected session.
                await sock.send_json({"method": "thread/started", "params": {"thread": {"id": ids[1]}}})
                if rpc["method"] == "thread/start" and rpc["params"].get("ephemeral"):
                    await sock.send_json({"id": rpc["id"], "result": {"thread": {
                        "id": ids[1], "ephemeral": True, "turns": []}}})
                elif rpc["method"] == "thread/fork":
                    await sock.send_json({"id": rpc["id"], "error": {"code": -1, "message": "failed"}})
                else:
                    await sock.send_json({"id": rpc["id"], "result": {"thread": {"id": rpc["params"]["fixture"]}}})
            return sock

        remote = web.Application()
        remote.router.add_get("/", upstream)
        async with TestServer(remote) as target, ClientSession() as client:
            server.REMOTE_PORT = target.port
            server.TOKEN_FILE.write_text("test-upstream")
            proxy = server.ProxyServer()
            await proxy.start()
            self.addAsyncCleanup(proxy.close)
            server.PROXY_PORT = proxy.runner.addresses[0][1]
            ws, one = server.create_workspace("codex", "/work", loop=self.loop)
            two = server.add_terminal_to_workspace(ws, None, "codex", "/work", loop=self.loop)

            async def connect(term, thread_id, method):
                argv = term.pty.argv
                self.assertIn("--remote-auth-token-env", argv)
                url = argv[argv.index("--remote") + 1]
                route = term.pty.env[argv[argv.index("--remote-auth-token-env") + 1]]
                async with client.ws_connect(url, headers={"Authorization": "Bearer " + route}) as sock:
                    for i, op in enumerate((method, "thread/read", "thread/fork")):
                        await sock.send_json({"id": i, "method": op, "params": {"fixture": ids[1] if i else thread_id}})
                        self.assertEqual((await sock.receive_json())["method"], "thread/started")
                        self.assertEqual((await sock.receive_json())["id"], i)
                    await sock.send_json({"id": 3, "method": "thread/start", "params": {
                        "ephemeral": True, "threadSource": "thread_title"}})
                    await sock.receive_json()
                    await sock.receive_json()
                    await sock.send_bytes(b"binary")
                    self.assertEqual(await sock.receive_bytes(), b"binary")
                return route

            routes = await asyncio.wait_for(asyncio.gather(
                connect(one, ids[0], "thread/start"), connect(two, ids[1], "thread/resume")
            ), 5)
            self.assertEqual(received, [("codex.test", "Bearer test-upstream")] * 2)
            self.assertNotEqual(*routes)
            saved = server.STATE_FILE.read_text()
            self.assertNotIn("test-upstream", saved)
            for route in routes:
                self.assertNotIn(route, saved)
            for term, thread_id in zip((one, two), ids):
                self.assertEqual(json.loads(saved)["terminals"][term.id]["spec"]["thread_id"], thread_id)
                self.assertNotIn("thread_id", server.terminal_to_tab_spec(term))
            self.restart()
            for term, thread_id in zip((one, two), ids):
                argv = server.TERMINALS[term.id].pty.argv
                self.assertIn("resume", argv)
                self.assertIn(thread_id, argv)
                self.assertNotIn("--last", argv)
