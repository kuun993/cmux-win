import asyncio
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import quote

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

import workspace_files as files
from remote_profiles import RemoteProfile


class FilesTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "my project"
        self.root.mkdir()
        self.note = self.root / "笔记.txt"
        self.note.write_bytes(b"\xef\xbb\xbfhello\r\n")
        self.ssh = RemoteProfile("demo", "Demo", ssh_target="test-host", ssh_port=2202)
        self.server = SimpleNamespace(
            get_profile=lambda name: self.ssh,
            TERMINALS={"tab": SimpleNamespace(spec={"kind": "shell", "local_cwd": str(self.root)})},
        )
        app = web.Application()
        files.register(app, self.server)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.headers = {"X-Cmux-Files": "1", "Origin": str(self.client.make_url("/")).rstrip("/")}

    async def call(self, action, status=200, **body):
        response = await self.client.post("/api/files/" + action, headers=self.headers, json=body)
        result = await response.json()
        self.assertEqual(response.status, status, result)
        return result

    async def open_root(self):
        return (await self.call("open", path=str(self.root)))["root"]

    async def upload(self, root, path, data):
        headers = {**self.headers, "X-Cmux-Root": root, "X-Cmux-Path": quote(path)}
        return await self.client.post("/api/files/upload", headers=headers, data=data)

    async def test_only_same_origin_explicit_directory_or_bound_terminal(self):
        for headers in ({}, {**self.headers, "Origin": "http://example.org"},
                        {**self.headers, "Sec-Fetch-Site": "cross-site"}):
            response = await self.client.post("/api/files/open", headers=headers, json={"path": str(self.root)})
            self.assertEqual(response.status, 403)
        for invalid in ({}, {"path": "."}, {"terminal_id": "absent"}, {"path": str(self.note)},
                        {"terminal_id": "tab", "path": str(self.root.parent)}):
            await self.call("open", status=400, **invalid)
        result = await self.call("open", terminal_id="tab")
        self.assertEqual([item["name"] for item in result["entries"]], [self.note.name])
        await self.call("close", root=result["root"])
        await self.call("list", status=403, root=result["root"])
        await self.call("list", status=403, root=str(self.root))
        self.assertIsNone((await self.call("open", path=str(self.root) + os.sep))["windows_path"])

    async def test_changed_ssh_target_does_not_rebind_a_restored_terminal(self):
        self.server.TERMINALS["remote"] = SimpleNamespace(spec={
            "kind": "ssh", "remote_cwd": "/project", "profile_id": "demo",
            "binding": ["old-host", 22, False],
        })
        with patch.object(files, "_ssh", side_effect=AssertionError("stale SSH binding")):
            await self.call("open", status=400, terminal_id="remote")

    async def test_windows_drive_path_is_allowed_for_wsl_only(self):
        self.assertEqual(files.wsl_paths("Ubuntu 24.04", r"C:\src")[1], "/mnt/c/src")
        await self.call("open", status=400, path=r"\\host\share")

    async def test_relative_names_only_and_no_links(self):
        key = await self.open_root()
        for path in ("../escape", "..\\escape", str(self.note), "C:/escape", "a//b", "a:stream", "AUX",
                     "a/.", "b.", "b ", "a\nx", "\\test", ""):
            with self.subTest(path):
                self.assertEqual((await self.upload(key, path, b"bad")).status, 400)
        outside = self.root.parent / "outside"
        outside.mkdir()
        try:
            (self.root / "link").symlink_to(outside, target_is_directory=True)
        except OSError:
            self.skipTest("no symlink support")
        self.assertEqual((await self.upload(key, "link/test", b"bad")).status, 403)
        await self.call("list", status=403, root=key, path="link")
        self.assertFalse((outside / "test").exists())

    async def test_editor_preserves_bom_newlines_and_rejects_a_stale_revision(self):
        target = {"root": await self.open_root(), "path": self.note.name}
        initial = await self.call("read", **target)
        self.assertEqual(initial["text"], "hello\n")
        saved = await self.call("save", text="再见\n", revision=initial["revision"], **target)
        self.assertNotEqual(initial["revision"], saved["revision"])
        self.assertEqual(self.note.read_bytes(), b"\xef\xbb\xbf" + "再见\r\n".encode())
        self.note.write_bytes(b"from editor")
        await self.call("save", status=409, revision=saved["revision"], text="stale", **target)
        self.assertEqual(self.note.read_bytes(), b"from editor")
        await self.call("save", status=400, text="no revision", **target)

    async def test_simultaneous_save_has_one_winner(self):
        target = {"root": await self.open_root(), "path": self.note.name}
        revision = (await self.call("read", **target))["revision"]
        results = await asyncio.gather(*(self.client.post("/api/files/save", headers=self.headers, json={
            **target, "text": word, "revision": revision,
        }) for word in ("first", "second")))
        self.assertEqual(sorted(result.status for result in results), [200, 409])

    async def test_large_text_is_read_only_and_binary_is_download_only(self):
        target = {"root": await self.open_root(), "path": self.note.name}
        revision = (await self.call("read", **target))["revision"]
        large = "中" * 400000
        # Stream the large JSON in this request to avoid blocking the aiohttp test client.
        payload = io.BytesIO(json.dumps(dict(target, revision=revision, text=large), ensure_ascii=False).encode())
        response = await self.client.post("/api/files/save", data=payload,
                                          headers={**self.headers, "Content-Type": "application/json"})
        self.assertEqual(response.status, 413)
        self.note.write_text(large, encoding="utf8")
        preview = await self.call("read", **target)
        self.assertTrue(preview["readonly"])
        self.assertTrue(large.startswith(preview["text"]))
        self.assertTrue(0 < len(preview["text"]) < 400000)
        self.note.write_bytes(b"\x00binary")
        await self.call("read", status=415, **target)
        with self.note.open("wb") as handle:
            handle.truncate(33 * 1024 * 1024)
        await self.call("download", status=413, **target)

    async def test_binary_copy_between_roots_never_overwrites(self):
        source = await self.open_root()
        await self.call("mkdir", root=source, path="输出")
        dest = (await self.call("open", path=str(self.root / "输出")))["root"]
        name = "资料 #.bin"
        blob = bytes(range(256))
        self.assertEqual((await self.upload(source, name, blob)).status, 200)
        self.assertEqual((await self.upload(source, name, b"wrong")).status, 409)
        transfer = {"source": source, "from_path": name, "root": dest, "path": ""}
        await self.call("copy", **transfer)
        await self.call("copy", status=409, **transfer)
        response = await self.client.post("/api/files/download", headers=self.headers, json={
            "root": dest, "path": name,
        })
        self.assertEqual(await response.read(), blob)
        self.assertEqual(response.content_type, "application/octet-stream")
        self.assertIn("attachment", response.headers["Content-Disposition"])

    def test_windows_and_wsl_path_forms(self):
        self.assertEqual(files.wsl_paths("Ubuntu", "/home/张 三"),
                         (r"\\wsl.localhost\Ubuntu\home\张 三", "/home/张 三"))
        self.assertEqual(files.wsl_paths("Ubuntu", r"\\wsl$\Ubuntu\home\张 三")[1], "/home/张 三")
        self.assertEqual(files.wsl_paths("Ubuntu", r"D:\项目\src")[1], "/mnt/d/项目/src")
        for distro, path in (("..", "/home"), ("a\\b", "/"), ("Ubuntu", "/a/../b"),
                             ("test", r"\\server\dir"), ("Ubuntu", r"\\wsl$\Debian\home")):
            with self.assertRaises(ValueError):
                files.wsl_paths(distro, path)

    @unittest.skipIf(os.name == "nt", "uses POSIX shell to exercise the OpenSSH command")
    async def test_ssh_worker_over_stdio_and_profile_change(self):
        # Substitute only the transport. Execute the actual remote command in a fresh Python process.
        launcher = self.root.parent / "ssh"
        launcher.write_text("""#!/bin/sh
while [ "$#" -gt 2 ]; do shift; done
[ "$1" = test-host ] || exit 2
exec /bin/sh -c "$2"
""")
        launcher.chmod(0o700)
        self.enterContext(patch.dict(os.environ, HOME=str(self.root), PATH=str(launcher.parent) + os.pathsep + os.environ["PATH"]))
        self.server.TERMINALS["ssh"] = SimpleNamespace(spec={
            "kind": "ssh", "profile_id": "demo", "binding": self.ssh.binding("ssh"),
        })
        home = await self.call("open", terminal_id="ssh")
        self.assertEqual(home["path"], str(self.root))
        self.assertIn(self.note.name, [entry["name"] for entry in home["entries"]])
        folder = self.root / "project ' $HOME"
        folder.mkdir()
        key = (await self.call("open", path=str(folder), profile_id="demo"))["root"]
        source = await self.open_root()
        await self.call("copy", source=source, from_path=self.note.name, root=key, path="")
        target = {"root": key, "path": self.note.name}
        doc = await self.call("read", **target)
        await self.call("save", revision=doc["revision"], text="来自远端", **target)
        self.assertEqual((folder / self.note.name).read_text("utf-8-sig"), "来自远端")
        result = await self.client.post("/api/files/download", headers=self.headers, json=target)
        self.assertEqual(await result.read(), (folder / self.note.name).read_bytes())
        self.ssh = RemoteProfile("demo", "Demo", ssh_target="other.test")
        await self.call("read", status=409, **target)


@unittest.skipUnless(os.getenv("CMUX_WIN_BROWSER_TEST") == "1", "requires Playwright")
class FileBrowserTests(unittest.IsolatedAsyncioTestCase):
    async def test_browser_transfer_preview_save_and_conflict(self):
        from playwright.async_api import async_playwright, expect

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        left = Path(temp.name) / "left"
        right = Path(temp.name) / "right"
        left.mkdir()
        right.mkdir()
        note = left / "文档.txt"
        note.write_bytes(b"old\r\n")
        (left / "drag.txt").write_text("drag")
        app = web.Application()
        files.register(app, SimpleNamespace(TERMINALS={}))

        async def index(request):
            return web.Response(content_type="text/html", text="""<!doctype html><meta charset="utf-8">
                <link rel="stylesheet" href="/static/style.css">
                <link rel="stylesheet" href="/static/workspace_files.css">
                <body><script>
                const state = {terminals:{}}, statusInfo = {profiles:[]}, focusedTerminalId = null;
                function iconSvg(name){return '';}
                </script><script src="/static/workspace_files.js"></script></body>""")

        async def doctor(request):
            return web.json_response({"home": str(left), "wsl_distros": ["Ubuntu 24.04"]})

        app.router.add_get("/api/doctor", doctor)
        app.router.add_get("/", index)
        app.router.add_static("/static", Path(__file__).resolve().parents[1] / "static")
        server = TestServer(app)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        async with async_playwright() as pw:
            browser = await pw.chromium.launch()
            page = await browser.new_page(viewport={"width": 820, "height": 540})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            await page.context.grant_permissions(["clipboard-read", "clipboard-write"])
            await page.goto(str(server.make_url("/")))
            self.assertTrue(await page.evaluate("!!window.workspaceFiles"), "file manager not loaded")
            await page.evaluate("workspaceFiles.open()")
            source, dest = page.locator(".wf-pane").first, page.locator(".wf-pane").last
            await expect(source.get_by_label("根目录", exact=True)).to_have_value(str(left))
            await dest.get_by_label("文件环境").select_option("wsl")
            await expect(dest.get_by_label("WSL 发行版")).to_have_value("Ubuntu 24.04")
            await dest.get_by_label("文件环境").select_option("local")
            await dest.get_by_label("根目录", exact=True).fill(str(right))
            await dest.get_by_role("button", name="打开", exact=True).click()
            await expect(dest.get_by_text("空目录", exact=False)).to_be_visible()
            await source.get_by_text(note.name, exact=True).click()
            editor = page.locator("#workspace-files textarea")
            await expect(editor).to_have_value("old\n")
            await editor.fill("new\n")
            await page.keyboard.press("Control+s")
            await expect(page.get_by_text("已保存", exact=False)).to_be_visible()
            self.assertEqual(note.read_bytes(), b"new\r\n")
            note.write_text("outside")
            await editor.fill("unsaved")
            await page.keyboard.press("Control+s")
            await expect(page.get_by_text("文件已变更", exact=False)).to_be_visible()
            self.assertEqual(note.read_text(), "outside")
            await expect(editor).to_have_value("unsaved")
            page.once("dialog", lambda dialog: asyncio.create_task(dialog.accept()))
            await page.keyboard.press("Escape")
            await expect(editor).to_be_hidden()
            await source.get_by_text("drag.txt", exact=True).drag_to(dest.locator(".wf-list"))
            await expect(dest.get_by_text("drag.txt", exact=True)).to_be_visible()
            self.assertEqual((right / "drag.txt").read_text(), "drag")
            await source.get_by_text(note.name, exact=True).focus()
            await page.keyboard.press("Control+c")
            await dest.locator(".wf-list").focus()
            await page.keyboard.press("Control+v")
            await expect(dest.get_by_text(note.name, exact=True)).to_be_visible()
            self.assertEqual((right / note.name).read_text(), "outside")
            await dest.locator("input[type=file]").set_input_files({
                "name": "测试.bin", "mimeType": "application/octet-stream", "buffer": b"\0abc",
            })
            await expect(dest.get_by_text("测试.bin", exact=True)).to_be_visible()
            async with page.expect_download() as event:
                await dest.get_by_role("button", name="下载 测试.bin").click()
            download = await event.value
            self.assertEqual((await download.path()).read_bytes(), b"\0abc")
            await page.evaluate("""async () => {
                const canvas = document.createElement('canvas');
                const png = await new Promise(resolve => canvas.toBlob(resolve));
                await navigator.clipboard.write([new ClipboardItem({'image/png':png})]);
            }""")
            await dest.locator(".wf-list").focus()
            await page.keyboard.press("Control+v")
            png = dest.locator(".wf-name").filter(has_text=".png")
            await expect(png).to_be_visible()
            self.assertTrue((right / await png.inner_text()).read_bytes().startswith(b"\x89PNG"))
            await png.click()
            await expect(page.locator(".wf-view img")).to_be_visible()
            await page.get_by_role("button", name="复制图片").click()
            await expect(page.get_by_text("已复制图片到系统剪贴板")).to_be_visible()
            await page.keyboard.press("Escape")
            for width in (820, 390, 1440):
                await page.set_viewport_size({"width": width, "height": 720})
                self.assertTrue(await page.locator(".wf-pane").evaluate_all(
                    "items => items.every(el => el.scrollWidth <= el.clientWidth + 1)"))
            self.assertFalse(errors)
            await browser.close()
