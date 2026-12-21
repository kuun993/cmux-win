import asyncio
import json
import shlex
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestServer, TestClient

with patch.dict(sys.modules, winpty=types.SimpleNamespace(PtyProcess=None)):
    import server


class Process:
    def __init__(self, argv, **kwargs):
        self.argv = argv
        self.exitstatus = 0

    def terminate(self, force):
        pass


class ProfileTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.loop = asyncio.get_running_loop()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.ssh = dict(id="dev", name="Dev", ssh_target="devbox", ssh_port=2202, tmux=True)
        self.token = self.root / "fixture"
        self.token.write_text("fixture-only")
        self.codex = dict(id="api", name="Test", remote_host="127.0.0.1", tls=False,
                          remote_ingress_host="app.test", files_host="files.test",
                          token_file=str(self.token), default_remote_cwd="/work")
        cfg = dict(server.CFG, profiles=[self.ssh, self.codex], active_profile="dev")
        self.enterContext(patch.multiple(
            server, CFG=cfg, CONFIG_FILE=self.root / "config.json", STATE_FILE=self.root / "state.json",
            WORKSPACES=[], TERMINALS={}, NOTIFICATIONS=[], ACTIVE_WORKSPACE=None,
            PORT_FORWARDS={}, PROXY_PORT=0, PROXY_BIND_ERROR=None, RESTORE_SESSIONS=True,
            find_codex_argv=lambda: ["codex"], PtyProcess=types.SimpleNamespace(spawn=Process),
        ))
        self.enterContext(patch.object(server.Terminal, "_reader", lambda *a: None))
        self.addCleanup(self.shutdown)

    def shutdown(self):
        for t in server.TERMINALS.values():
            t.close()
        for item in server.PORT_FORWARDS.values():
            item["server"].close()

    async def test_switch_restore_and_template_have_distinct_session_semantics(self):
        cwd = "/home/dev/a 'b' $HOME"
        ws, term = server.create_workspace("ssh", cwd, loop=self.loop)
        self.assertEqual(term.pty.argv[-2], "devbox")
        self.assertEqual(shlex.split(term.pty.argv[-1])[-1], cwd)
        self.assertIn("2202", term.pty.argv)
        session = term.spec["tmux_session"]
        server.CFG["active_profile"] = "api"
        tab = server.terminal_to_tab_spec(term)
        self.assertNotIn("tmux_session", tab)
        _, tid = server.create_workspace_from_template({"layout": {"tabs": [tab]}}, "/other", self.loop)
        self.assertNotEqual(server.TERMINALS[tid].spec["tmux_session"], session)
        other = server.split_pane(ws, None, "row", "codex", loop=self.loop)
        self.assertEqual(other.spec["profile_id"], "api")
        self.assertEqual(other.spec["remote_cwd"], "/work")
        server.save_state()
        self.shutdown()
        server.TERMINALS.clear()
        server.load_state(self.loop)
        self.assertIn(session, server.TERMINALS[term.id].pty.argv[-1])
        self.assertNotIn("fixture-only", server.STATE_FILE.read_text())
        self.ssh["ssh_target"] = "new-host"
        self.shutdown()
        server.TERMINALS.clear()
        server.load_state(self.loop)
        self.assertEqual(server.TERMINALS[term.id].state, "failed")
        self.assertTrue(server.TERMINALS[other.id].alive)

    async def test_refuse_invalid_profile_or_binding_before_spawning(self):
        for profile in (dict(self.ssh, ssh_target="-oBadOption"), dict(self.ssh, ssh_target="box\ncmd"),
                        dict(self.ssh, ssh_port=70000), dict(self.codex, token_file=""),
                        dict(self.codex, remote_host="not/a/host"), dict(self.codex, tls="false")):
            with self.subTest(profile=profile), self.assertRaises(ValueError):
                server.remote_profiles(dict(server.CFG, profiles=[profile]))
        for kind, profile_id in (("ssh", "api"), ("codex", "dev"), ("ssh", "missing")):
            with self.assertRaises(ValueError):
                server.create_workspace(kind, loop=self.loop, profile_id=profile_id)
        self.assertFalse(server.TERMINALS)

    async def test_select_persists_and_deleting_a_used_profile_is_refused(self):
        app = web.Application()
        app.router.add_post("/select", server.api_select_profile)
        app.router.add_post("/config", server.api_config)
        app.router.add_get("/status", server.api_status)
        async with TestClient(TestServer(app)) as client:
            result = await (await client.get("/status")).json()
            self.assertIsNone(result["remote_ok"])
            self.assertNotIn(str(self.token), json.dumps(result))
            server.create_workspace("ssh", loop=self.loop)
            self.assertEqual((await client.post("/select", json={"profile_id": "bad"})).status, 400)
            self.assertEqual((await client.post("/select", json={"profile_id": "api"})).status, 200)
            self.assertEqual((await client.post("/config", json={"profiles": [self.codex]})).status, 409)
            saved = json.loads(server.CONFIG_FILE.read_text())
            self.assertEqual(saved["active_profile"], "api")
            self.assertEqual(len(saved["profiles"]), 2)

    async def test_only_transport_loss_reconnects_and_close_cancels_retry(self):
        with patch.object(server, "RECONNECT_DELAYS", (0, 1)):
            _, t = server.create_workspace("ssh", loop=self.loop)
            original = t.pty
            original.exitstatus = 255
            t.queue.put_nowait(None)
            async with asyncio.timeout(2):
                while t.pty is original or not t.alive:
                    await asyncio.sleep(.001)
            self.assertEqual(t.pty.argv, original.argv)
            t.pty.exitstatus = 255
            t.queue.put_nowait(None)
            await asyncio.sleep(.01)
            self.assertEqual(t.state, "reconnecting")
            t.close()
            self.assertIsNone(t.retry_task)
            _, normal = server.create_workspace("ssh", loop=self.loop)
            normal.queue.put_nowait(None)
            await asyncio.sleep(.01)
            self.assertEqual(normal.state, "exited")

    async def test_preview_ports_are_scoped_to_the_remote(self):
        port = await server.ensure_port_forward(8000, "dev")
        self.assertEqual(await server.ensure_port_forward(8000, "dev"), port)
        self.assertNotEqual(await server.ensure_port_forward(8000, "api"), port)

    async def test_proxy_and_upload_use_original_profile_after_switch(self):
        seen = []

        async def record(request):
            seen.append((request.host, request.headers["Authorization"]))
            if request.method == "PUT":
                return web.json_response({"path": request.query["path"]})
            sock = web.WebSocketResponse()
            await sock.prepare(request)
            await sock.send_str("ready")
            await sock.receive()
            return sock

        app = web.Application()
        app.router.add_get("/", record)
        app.router.add_put("/upload", record)
        async with TestServer(app) as upstream, ClientSession() as client:
            self.codex.update(remote_port=upstream.port, upload_dir="/uploads")
            proxy = server.ProxyServer()
            await proxy.start()
            self.addAsyncCleanup(proxy.close)
            _, t = server.create_workspace("codex", loop=self.loop, profile_id="api")
            addr = f"ws://127.0.0.1:{proxy.runner.addresses[0][1]}/"
            async with client.ws_connect(addr, headers={"Authorization": "Bearer " + t.route}) as ws:
                self.assertEqual(await ws.receive_str(), "ready")
            res = await asyncio.to_thread(server.remote_upload, "x.txt", b"test", t.profile)
            self.assertTrue(res["path"].startswith("/uploads/"))
            self.assertEqual(seen, [("app.test", "Bearer fixture-only"), ("files.test", "Bearer fixture-only")])

    async def test_failed_reconnect_stops_and_plain_ssh_templates_use_home(self):
        self.ssh["tmux"] = False
        _, tid = server.create_workspace_from_template({"layout": {"tabs": [{"kind": "ssh"}]}}, "", self.loop)
        t = server.TERMINALS[tid]
        self.assertEqual(t.pty.argv[-1], "devbox")
        with patch.object(server, "RECONNECT_DELAYS", (0,)):
            for attempt in range(2):
                old = t.pty
                old.exitstatus = 255
                t.queue.put_nowait(None)
                async with asyncio.timeout(1):
                    while t.pty is old and t.state != "failed":
                        await asyncio.sleep(.001)
            self.assertEqual(t.state, "failed")
            self.assertFalse(t.alive)

    async def test_codex_lost_upstream_resumes_exact_thread(self):
        app = web.Application()

        async def disconnect(request):
            sock = web.WebSocketResponse()
            await sock.prepare(request)
            await sock.close(code=1011)
            return sock

        app.router.add_get("/", disconnect)
        async with TestServer(app) as upstream, ClientSession() as client:
            self.codex.update(remote_port=upstream.port)
            proxy = server.ProxyServer()
            await proxy.start()
            self.addAsyncCleanup(proxy.close)
            _, t = server.create_workspace("codex", loop=self.loop, profile_id="api")
            thread_id = "019c7714-3b77-74d1-9866-e1f484aae2ab"
            t.spec.update(thread_id=thread_id, thread_empty=False)
            address = f"ws://127.0.0.1:{proxy.runner.addresses[0][1]}/"
            async with client.ws_connect(address, headers={"Authorization": "Bearer " + t.route}) as ws:
                await ws.receive()
            self.assertTrue(t.upstream_lost)
            with patch.object(server, "RECONNECT_DELAYS", (0,)):
                old = t.pty
                t.queue.put_nowait(None)
                async with asyncio.timeout(1):
                    while t.pty is old:
                        await asyncio.sleep(.001)
                self.assertEqual(t.pty.argv[1:3], ["resume", thread_id])

    async def test_preview_origin_cannot_select_profiles(self):
        app = web.Application(middlewares=[server.local_origin])
        app.router.add_post("/select", server.api_select_profile)
        async with TestClient(TestServer(app)) as client:
            res = await client.post("/select", headers={"Origin": "http://127.0.0.1:3000"}, json={"profile_id": "api"})
            self.assertEqual(res.status, 403)
            self.assertEqual(server.CFG["active_profile"], "dev")
