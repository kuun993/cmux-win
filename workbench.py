"""Windows workspace paths, diagnostics and opt-in local terminal recovery."""
import asyncio
import base64
import ctypes
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

from aiohttp import web

import history_store
import pty_backend

START = time.monotonic()
HISTORY_LIMIT = 32768
CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]P_X^][^\x1b\x07]*(?:\x07|\x1b\\|$)|[@-_])")
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
LOOPBACK = re.compile(
    r"(?<![\w./@-])(?:(https?)://)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):"
    r"([0-9]{1,5})(?=[/\s?#,;\x1b]|$)", re.I)


def distribution_names(output):
    # wsl.exe writes UTF-16 even on machines configured with a UTF-8 console.
    encoding = "utf-16le" if b"\x00" in output else "utf-8"
    return [s.strip() for s in output.decode(encoding, "replace").lstrip("\ufeff").splitlines()
            if s.strip()]


def distributions():
    if sys.platform != "win32" or not shutil.which("wsl.exe"):
        return []
    try:
        proc = subprocess.run(["wsl.exe", "--list", "--quiet"], stdin=subprocess.DEVNULL,
                              capture_output=True, creationflags=CREATION_FLAGS, timeout=4)
        return distribution_names(proc.stdout) if proc.returncode == 0 else []
    except (OSError, subprocess.TimeoutExpired):
        return []


def directory_options(profile, cwd, distro):
    fields = {}
    if distro:
        if profile != "wsl" or not isinstance(distro, str) or not re.fullmatch(r"[\w.][\w. +()-]{0,127}", distro):
            raise ValueError("请选择有效的 WSL 发行版")
        fields["wsl_distro"] = distro
    if not cwd:
        return fields
    if not isinstance(cwd, str) or re.search(r"[\0\r\n]", cwd):
        raise ValueError("目录格式无效")
    if profile == "wsl":
        if re.match(r"^[a-zA-Z]:[\\/]", cwd):
            cwd = "/mnt/" + cwd[0].lower() + cwd[2:].replace("\\", "/")
        if not cwd.startswith("/"):
            raise ValueError("请填写 Linux 绝对路径或带盘符的 Windows 路径")
        fields["local_cwd"] = cwd
    else:
        folder = Path(cwd).expanduser()
        if not folder.is_absolute() or not folder.is_dir():
            raise ValueError("本机目录不存在，请提供绝对路径")
        fields["local_cwd"] = str(folder.resolve())
    return fields


def shell_args(spec):
    if spec.get("shell_profile") != "wsl":
        return []
    args = []
    if spec.get("wsl_distro"):
        args.extend(["--distribution", spec["wsl_distro"]])
    if spec.get("local_cwd"):
        args.extend(["--cd", spec["local_cwd"]])
    return args


class PreviewHints:
    """Extract explicit local addresses from a terminal. Never dial suggested ports."""

    def __init__(self):
        self.tail = ""
        self.urls = []

    def observe(self, chunk):
        # Retain the raw suffix so split escape sequences are parsed on the next read.
        data = self.tail + chunk.decode("utf-8", errors="ignore")
        self.tail = data[-128:]
        if ":" not in data:
            return False
        changed = False
        text = ANSI.sub("", data)
        for found in LOOPBACK.finditer(text):
            scheme, digits = found.groups()
            if not 0 < int(digits) <= 65535:
                continue
            url = f"{(scheme or 'http').lower()}://localhost:{int(digits)}"
            # Keep an explicit helper path but discard query strings and fragments.
            if text.endswith("[cmux preview] ", 0, found.start()):
                path = re.match(r"/(?!/)[\w./%+~-]{1,256}(?=[?#\s]|$)", text[found.end():])
                if path:
                    url += path.group()
            if url not in self.urls:
                self.urls.append(url)
                del self.urls[:-8]
                changed = True
        return changed


def plain_history(data):
    text = bytes(data).decode("utf-8", errors="replace")
    return CONTROL.sub("", ANSI.sub("", text)).replace("\r\n", "\n").replace("\r", "\n")[-HISTORY_LIMIT:]


class Blob(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]


def protect(data, decrypt=False):
    """DPAPI user scope. Never fall back to a plaintext snapshot."""
    if sys.platform != "win32":
        raise OSError("Windows DPAPI required")
    source = ctypes.create_string_buffer(data)
    src = Blob(len(data), ctypes.addressof(source))
    dest = Blob()
    api = ctypes.windll.crypt32
    fn = api.CryptUnprotectData if decrypt else api.CryptProtectData
    if not fn(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(dest)):
        raise ctypes.WinError()
    try:
        return ctypes.string_at(dest.data, dest.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(dest.data))


def encode_history(data):
    if not data:
        return ""
    try:
        return base64.b64encode(protect(plain_history(data).encode("utf-8"))).decode("ascii")
    except OSError:
        return ""


def decode_history(text):
    if not text or not isinstance(text, str) or len(text) > 256 * 1024:
        return b""
    try:
        clean = plain_history(protect(base64.b64decode(text, validate=True), decrypt=True))
        return (clean.replace("\n", "\r\n") + "\r\n").encode("utf-8")
    except (ValueError, OSError):
        return b""


def valid_layout(node, depth=0):
    if node is None:
        return True
    if not isinstance(node, dict) or depth > 128:
        return False
    if node.get("type") == "leaf":
        return (isinstance(node.get("tabs"), list) and all(isinstance(t, str) for t in node["tabs"])
                and type(node.get("active", 0)) is int)
    return (node.get("type") == "split" and valid_layout(node.get("a"), depth + 1)
            and valid_layout(node.get("b"), depth + 1))


def valid_snapshot(obj):
    if not (isinstance(obj, dict) and isinstance(obj.get("workspaces"), list)
            and isinstance(obj.get("terminals", {}), dict)
            and isinstance(obj.get("notifications", []), list)):
        return False
    for ws in obj["workspaces"]:
        if not (isinstance(ws, dict) and isinstance(ws.get("id"), str) and valid_layout(ws.get("layout"))):
            return False
    for item in obj.get("terminals", {}).values():
        if not isinstance(item, dict) or not isinstance(item.get("spec"), dict):
            return False
    return all(isinstance(n, dict) for n in obj.get("notifications", []))


def read_snapshot(path):
    for src in (path, path.with_suffix(".backup")):
        try:
            obj = json.loads(src.read_text(encoding="utf-8"))
            if valid_snapshot(obj):
                return obj, src != path
        except (ValueError, OSError, RecursionError):
            continue
    return None, False


def save_snapshot(path, data):
    previous, recovered = read_snapshot(path)
    history_store.stage(path, data)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    if path.is_file():
        # Keep the last readable version even after a corrupt file was recovered.
        if previous is not None and not recovered:
            backup = path.with_suffix(".backup")
            stage = path.with_suffix(".backup.tmp")
            shutil.copyfile(path, stage)
            stage.replace(backup)
    tmp.replace(path)
    history_store.prune(path, data, previous)


def environment(server):
    distros = distributions()
    checks = []
    def add(key, label, ready, advice):
        checks.append({"id": key, "name": label, "ok": bool(ready),
                       "help": "可用" if ready else advice})

    shells = server.shell_profiles_info()
    add("shell", "本机终端", any(row["available"] for row in shells), "检查 PowerShell 或 CMD 路径")
    backend = pty_backend.backend_name()
    native = backend == "rust"
    available = pty_backend._HELPER.is_file() if native else (
        backend == "winpty" and (sys.modules.get("winpty") is not None or importlib.util.find_spec("winpty")))
    add("pty", "PTY · " + backend, available, "检查 cmux-pty.exe 或安装 pywinpty，并核对 CMUX_WIN_PTY 设置")
    add("ssh", "OpenSSH", shutil.which("ssh"), "在 Windows 可选功能中安装 OpenSSH 客户端")
    add("wsl", "WSL", distros, "可选，使用 wsl --install 安装 Linux 发行版")
    add("git", "Git", shutil.which("git"), "安装 Git for Windows 并加入 PATH 后重启服务")
    try:
        codex = server.find_codex_argv()
    except RuntimeError:
        codex = None
    add("codex", "Codex", codex, "安装 Codex CLI，确保当前用户可以执行 codex")
    for name in ("Claude", "Gemini"):
        add(name.lower(), name, shutil.which(name.lower()), "可选，安装对应 CLI 后重启服务")
    add("proxy", "Codex 代理", not server.PROXY_BIND_ERROR, server.PROXY_BIND_ERROR or "")
    add("playwright", "浏览器自动化组件", importlib.util.find_spec("playwright"),
        "安装版已内置，源码版请安装 Playwright 及浏览器")
    return {"checks": checks, "shell_profiles": shells, "wsl_distros": distros, "home": str(Path.home()),
            "recovered": server.RECOVERY_NOTE, "history_supported": sys.platform == "win32",
            "restore_history": bool(server.CFG.get("restore_history"))}


def resources(server):
    terms = tuple(server.TERMINALS.values())
    info = {"uptime": round(time.monotonic() - START), "process_id": os.getpid(),
            "alive": sum(t.alive for t in terms), "total": len(terms),
            "buffers": sum(len(t.buffer) for t in terms), "forwards": len(server.PORT_FORWARDS),
            "reconnecting": sum(t.state == "reconnecting" for t in terms)}
    if sys.platform == "win32":
        # PROCESS_MEMORY_COUNTERS has two DWORDs followed by eight SIZE_T fields.
        class Counters(ctypes.Structure):
            _fields_ = [("cb", ctypes.c_uint32), ("faults", ctypes.c_uint32),
                        ("peak", ctypes.c_size_t), ("working", ctypes.c_size_t),
                        ("other", ctypes.c_size_t * 6)]
        counters = Counters()
        counters.cb = ctypes.sizeof(counters)
        if ctypes.windll.psapi.GetProcessMemoryInfo(ctypes.c_void_p(-1), ctypes.byref(counters), counters.cb):
            info["memory"] = counters.working
    return info


async def ssh_check(profile):
    if not profile.ssh_target:
        raise ValueError("该服务器没有 SSH 目标")
    args = profile.ssh_base() + ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                                 profile.ssh_target, "printf 'cmux-ready\\n'; "
                                 "for x in tmux python3 git; do command -v \"$x\" >/dev/null && echo \"$x\"; done; :"]
    proc = await asyncio.create_subprocess_exec(*args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                                stderr=subprocess.DEVNULL, creationflags=CREATION_FLAGS)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), 12)
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    lines = out.splitlines()
    if proc.returncode or b"cmux-ready" not in lines:
        raise ValueError("请先在本机终端通过 ssh 登录并核对主机密钥。文件功能需要免交互认证。")
    return {tool: tool.encode() in lines for tool in ("tmux", "python3", "git")}


def register(app, server):
    async def doctor(request):
        return web.json_response(await asyncio.to_thread(environment, server))

    async def check(request):
        data = await request.json()
        try:
            return web.json_response(await ssh_check(server.get_profile(data["profile_id"])))
        except (ValueError, KeyError, OSError, asyncio.TimeoutError) as exc:
            return web.json_response({"error": str(exc) if isinstance(exc, ValueError)
                                      else "SSH 检查超时或客户端不可用"}, status=400)

    async def metrics(request):
        return web.json_response(resources(server))

    app.router.add_get("/api/doctor", doctor)
    app.router.add_post("/api/doctor/ssh", check)
    app.router.add_get("/api/resources", metrics)
