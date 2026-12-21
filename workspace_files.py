"""Two-pane file browser. Directory handles live only in the desktop server."""
import asyncio
import inspect
import json
import os
import re
import secrets
import shlex
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote

from aiohttp import web

TEXT_LIMIT = 1024 * 1024
TRANSFER_LIMIT = 32 * TEXT_LIMIT
JSON_LIMIT = 8 * TEXT_LIMIT
HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}


def _disk(root, action, path, data, revision, text_limit, transfer_limit):
    """Self-contained so the exact same operations can run in remote Python."""
    import codecs
    import hashlib
    import os
    import stat
    import tempfile
    from pathlib import Path

    def error(status, message):
        return {"error": message, "status": status}

    def link(st):
        return stat.S_ISLNK(st.st_mode) or getattr(st, "st_file_attributes", 0) & 1024

    def read(target, limit):
        with target.open("rb") as stream:
            return stream.read(limit + 1)

    try:
        target = Path.home() if root == "~" else Path(root)
        if link(target.lstat()) or not target.is_dir():
            return error(400, "请选择有效目录")
        for name in path.split("/") if path else ():
            target = target / name
            try:
                info = target.lstat()
            except FileNotFoundError:
                if action not in ("upload", "mkdir"):
                    raise
                continue
            if link(info) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                return error(403, "无法访问链接或特殊文件")
        if action == "list":
            entries = []
            truncated = False
            with os.scandir(target) as items:
                for entry in items:
                    if len(entries) >= 2000:
                        truncated = True
                        break
                    try:
                        info = entry.stat(follow_symlinks=False)
                        mode = info.st_mode
                        folder = stat.S_ISDIR(mode)
                        blocked = bool(link(info)) or not (folder or stat.S_ISREG(mode))
                        entries.append(dict(name=entry.name, directory=folder, blocked=blocked, size=info.st_size))
                    except OSError:
                        continue
            entries.sort(key=lambda item: (not item["directory"], item["name"].casefold()))
            return {"entries": entries, "truncated": truncated, "directory": str(target)}
        if action == "mkdir":
            target.mkdir()
            return {}
        if action == "upload":
            if len(data) > transfer_limit:
                return error(413, "文件超过传输上限")
            # Publish the complete file without replacing a pre-existing name.
            fd, temp = tempfile.mkstemp(dir=target.parent, prefix=".cmux-")
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(data)
                if os.name == "nt":
                    os.rename(temp, target)
                else:
                    os.link(temp, target)
            finally:
                if os.path.exists(temp):
                    os.unlink(temp)
            return {"size": len(data)}
        if not target.is_file():
            return error(400, "请选择文件")
        if action == "download":
            if info.st_size <= transfer_limit:
                blob = read(target, transfer_limit)
                if len(blob) <= transfer_limit:
                    return blob
            return error(413, "文件超过传输上限")
        original = read(target, text_limit)
        large = len(original) > text_limit
        if large:
            original = original[:65536]
        if b"\0" in original:
            return error(415, "二进制文件，请下载查看")
        text = codecs.getincrementaldecoder("utf-8-sig")().decode(original, final=not large)
        digest = hashlib.sha256(original).hexdigest()
        crlf = b"\r\n" in original
        remaining = original.replace(b"\r\n", b"")
        mixed = b"\r" in remaining or (crlf and b"\n" in remaining)
        readonly = large or mixed
        if action == "read":
            return dict(text=text.replace("\r\n", "\n"), readonly=readonly, truncated=large,
                        revision=None if readonly else digest, newline="CRLF" if crlf else "LF")
        if readonly or digest != revision:
            return error(409, "文件已变更，请复制保留编辑内容后重新打开")
        if crlf:
            data = data.replace(b"\n", b"\r\n")
        if original.startswith(codecs.BOM_UTF8):
            data = codecs.BOM_UTF8 + data
        if len(data) > text_limit:
            return error(413, "保存的文本不能超过 1 MiB")
        # Stage alongside the original, then re-check immediately before replacement.
        fd, temp = tempfile.mkstemp(dir=target.parent, prefix=".cmux-")
        try:
            with os.fdopen(fd, "wb") as out:
                out.write(data)
            os.chmod(temp, info.st_mode & 0o777)
            if link(target.lstat()) or read(target, text_limit) != original:
                return error(409, "文件已被其他程序修改")
            os.replace(temp, target)
        finally:
            if os.path.exists(temp):
                os.unlink(temp)
        return {"revision": hashlib.sha256(data).hexdigest(), "size": len(data)}
    except UnicodeDecodeError:
        return error(415, "仅预览 UTF-8 文本，请下载查看")
    except FileExistsError:
        return error(409, "已有同名文件或目录，未覆盖")
    except FileNotFoundError:
        return error(404, "文件或目录不存在，请刷新")
    except PermissionError:
        return error(403, "没有访问权限")
    except OSError:
        return error(400, "文件操作失败，请确认路径、权限和磁盘空间")


# No file names or contents are interpolated into the login shell's command.
_SSH_ENTRY = """
import json, sys
args = json.loads(sys.stdin.buffer.readline())
length = args.pop("length")
data = sys.stdin.buffer.read()
if len(data) != length:
    raise SystemExit(1)
result = _disk(data=data, **args)
blob = result if isinstance(result, bytes) else b''
meta = {'size': len(blob)} if isinstance(result, bytes) else result
sys.stdout.buffer.write(json.dumps(meta).encode('ascii') + b'\\n' + blob)
"""


async def _ssh(profile, args, data):
    worker = inspect.getsource(_disk) + _SSH_ENTRY
    command = profile.ssh_base() + ["-T", "-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes",
                                    "-o", "ForwardAgent=no", profile.ssh_target,
                                    "python3 -I -c " + shlex.quote(worker)]
    proc = await asyncio.create_subprocess_exec(
        *command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        limit=JSON_LIMIT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    try:
        proc.stdin.write(json.dumps(dict(args, length=len(data))).encode("ascii") + b"\n")
        proc.stdin.write(data)
        await proc.stdin.drain()
        proc.stdin.close()
        meta = json.loads(await proc.stdout.readline())
        if not isinstance(meta, dict):
            raise ValueError()
        result = meta
        if args["action"] == "download" and "error" not in meta:
            size = meta.get("size")
            if type(size) is not int or not 0 <= size <= TRANSFER_LIMIT:
                raise ValueError()
            result = await proc.stdout.readexactly(size)
        if await proc.stdout.read(1) or await proc.wait():
            raise ValueError()
        return result
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()


def _relative(path, *, empty=False):
    if empty and path == "":
        return path
    if not isinstance(path, str) or len(path) > 4096:
        raise ValueError("相对路径无效")
    for part in path.split("/"):
        if (not part or part.endswith((" ", ".")) or re.search(r'[\\:*?"<>|\x00-\x1f]', part)
                or re.fullmatch(r"(CON|NUL|AUX|PRN|COM[1-9]|LPT[1-9])(?:\..*)?", part, re.I)):
            raise ValueError("请使用目录内有效的相对路径")
    return path


def wsl_paths(distro, path):
    if (not isinstance(distro, str) or not re.fullmatch(r"\w[\w. +()-]{0,127}", distro)
            or distro.endswith((".", " "))):
        raise ValueError("请选择 WSL 发行版")
    path = path.replace("\\", "/")
    if path.startswith("//"):
        parts = path[2:].split("/", 2)
        if (len(parts) < 2 or parts[0].lower() not in ("wsl$", "wsl.localhost")
                or parts[1].casefold() != distro.casefold()):
            raise ValueError("WSL 路径与所选发行版不匹配")
        path = "/" + (parts[2] if len(parts) == 3 else "")
    if re.match(r"^[a-zA-Z]:/", path):
        path = "/mnt/" + path[0].lower() + path[2:]
    if not path.startswith("/"):
        raise ValueError("请输入 WSL 绝对路径")
    tail = _relative(path[1:].rstrip("/"), empty=True)
    return ("\\\\wsl.localhost\\" + distro + "\\" + tail.replace("/", "\\"), "/" + tail)


@dataclass
class _Root:
    location: str
    display: str
    profile_id: str = ""
    ssh: tuple = ()
    touched: float = 0

    async def run(self, server, action, path, data=b"", revision=None):
        args = dict(root=self.location, action=action, path=path, revision=revision,
                    text_limit=TEXT_LIMIT, transfer_limit=TRANSFER_LIMIT)
        if self.ssh:
            profile = server.get_profile(self.profile_id)
            if self.ssh != (profile.ssh_target, profile.ssh_port):
                return {"error": "SSH 目标已变更，请重新打开目录", "status": 409}
            try:
                result = await asyncio.wait_for(_ssh(profile, args, data), 60)
            except (OSError, ValueError, asyncio.IncompleteReadError, asyncio.TimeoutError):
                return {"error": "SSH 操作失败，请刷新核对文件，并确认免交互登录和远端 Python 3 可用", "status": 502}
        else:
            result = await asyncio.to_thread(_disk, data=data, **args)
        if action == "list" and "entries" in result:
            for entry in result["entries"]:
                try:
                    _relative(entry["name"])
                    if "/" in entry["name"]:
                        raise ValueError()
                except ValueError:
                    entry["blocked"] = True
        return result


def _root(server, body):
    if "terminal_id" in body:
        if set(body) != {"terminal_id"} or not isinstance(body["terminal_id"], str):
            raise ValueError("终端参数无效")
        term = server.TERMINALS.get(body["terminal_id"])
        if not term:
            raise ValueError("终端已关闭")
        spec = term.spec
        if spec["kind"] in ("ssh", "codex"):
            profile = server.get_profile(spec["profile_id"])
            if spec.get("binding") and spec["binding"] != profile.binding(spec["kind"]):
                raise ValueError("服务器配置已变更，请重新选择目录")
            body = {"path": spec.get("remote_cwd") or "~", "profile_id": spec["profile_id"]}
        else:
            body = {"path": spec.get("local_cwd")}
            if spec.get("shell_profile") == "wsl":
                body["distro"] = spec.get("wsl_distro")
    path = body.get("path") or ("~" if "profile_id" in body else "")
    if not isinstance(path, str) or not path or len(path) > 4096 or re.search(r"[\x00-\x1f]", path):
        raise ValueError("请输入根目录的绝对路径")
    if "profile_id" in body:
        if (not body["profile_id"] or "distro" in body
                or (path != "~" and not path.startswith("/")) or ".." in path.split("/")):
            raise ValueError("请选择 SSH 服务器并输入远端绝对路径")
        profile = server.get_profile(body["profile_id"])
        profile.binding("ssh")
        return _Root(path, path, profile.id, (profile.ssh_target, profile.ssh_port))
    if "distro" in body:
        return _Root(*wsl_paths(body["distro"], path))
    if not Path(path).is_absolute() or path.startswith(("//", "\\\\")) or ".." in Path(path).parts:
        raise ValueError("请输入本机绝对路径，WSL 目录请先选择发行版")
    path = str(Path(path))
    return _Root(path, path)


def register(app, server):
    roots = {}
    saves = asyncio.Lock()

    def lookup(token):
        entry = roots.get(token) if isinstance(token, str) else None
        if not entry or time.monotonic() - entry.touched > 7200:
            raise web.HTTPForbidden(text="目录已过期，请重新打开")
        entry.touched = time.monotonic()
        return entry

    async def perform(request):
        action = request.match_info["action"]
        if (request.remote != "127.0.0.1" or not re.fullmatch(r"(127\.0\.0\.1|localhost)(:\d+)?", request.host)
                or request.headers.get("Origin") != f"{request.scheme}://{request.host}"
                or request.headers.get("X-Cmux-Files") != "1"
                or request.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin"):
            raise web.HTTPForbidden(text="仅允许本机应用访问文件")
        if action == "upload":
            if request.content_type != "application/octet-stream":
                raise ValueError("请上传文件")
            root = lookup(request.headers.get("X-Cmux-Root"))
            path = _relative(unquote(request.headers.get("X-Cmux-Path", ""), errors="strict"))
            data = await request.clone(client_max_size=TRANSFER_LIMIT + 1).read()
            return await root.run(server, action, path, data)
        if request.content_type != "application/json":
            raise ValueError("请求格式无效")
        body = await request.clone(client_max_size=JSON_LIMIT).json()
        if not isinstance(body, dict):
            raise ValueError("请求参数无效")
        if action == "open":
            root = _root(server, body)
            result = await root.run(server, "list", "")
            if "error" not in result:
                if len(roots) >= 64:
                    roots.pop(min(roots, key=lambda key: roots[key].touched))
                if root.ssh and root.location == "~":
                    home = result["directory"]
                    if not isinstance(home, str) or not home.startswith("/"):
                        raise ValueError("请手动输入 SSH 目录")
                    root.location = root.display = home
                token = secrets.token_urlsafe(24)
                root.touched = time.monotonic()
                roots[token] = root
                result.update(root=token, path=root.display,
                              windows_path=root.location if root.location != root.display else None)
            return result
        root = lookup(body.get("root"))
        if action == "close":
            del roots[body["root"]]
            return {}
        path = _relative(body.get("path", ""), empty=action in ("list", "copy"))
        if action == "copy":
            source = lookup(body.get("source"))
            source_path = _relative(body.get("from_path"))
            data = await source.run(server, "download", source_path)
            if not isinstance(data, bytes):
                return data
            dest = (path + "/" if path else "") + source_path.split("/")[-1]
            return await root.run(server, "upload", _relative(dest), data)
        if action == "save":
            revision, text = body.get("revision"), body.get("text")
            if (not isinstance(revision, str) or not re.fullmatch("[a-f0-9]{64}", revision)
                    or not isinstance(text, str) or "\0" in text or "\r" in text):
                raise ValueError("文件版本或文本无效")
            data = text.encode("utf-8")
            if len(data) > TEXT_LIMIT:
                raise web.HTTPRequestEntityTooLarge(max_size=TEXT_LIMIT, actual_size=len(data))
            async with saves:
                return await root.run(server, action, path, data, revision)
        if action in ("list", "read", "download", "mkdir"):
            return await root.run(server, action, path)
        raise ValueError("未知文件操作")

    async def handler(request):
        try:
            result = await perform(request)
        except web.HTTPException as error:
            message = "文件超过大小限制" if error.status == 413 else error.text
            result = {"error": message, "status": error.status}
        except ValueError as error:
            result = {"error": str(error), "status": 400}
        if isinstance(result, bytes):
            return web.Response(body=result, content_type="application/octet-stream",
                                headers={**HEADERS, "Content-Disposition": "attachment"})
        status = result.get("status", 400) if "error" in result else 200
        return web.json_response(result, status=status, headers=HEADERS)

    app.router.add_post("/api/files/{action}", handler)
