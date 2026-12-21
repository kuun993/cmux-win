import asyncio
import http.client
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from dataclasses import asdict
from pathlib import Path

from aiohttp import ClientError, ClientSession, ClientTimeout, WSMsgType, WSServerHandshakeError, web
from winpty import PtyProcess

import browser_automation
import workbench
import workspace_files
import workspace_tasks
from remote_profiles import RemoteProfile, parse_profiles
from app_paths import APP_DIR, DATA_DIR, VERSION
from codex_session import ROUTE_ENV, relay, valid_thread_id

_SERVER = sys.modules[__name__]
PROXY_KEY = web.AppKey("proxy")
STATIC_DIR = APP_DIR / "static"
STATE_FILE = DATA_DIR / "state.json"
TEMPLATES_FILE = DATA_DIR / "templates.json"
READY_FILE = DATA_DIR / "server.ready"
LOG_FILE = DATA_DIR / "server.log"


def load_config():
    cfg = {
        "port": 18791,
        "proxy_port": 18790,
        "remote_host": "127.0.0.1",
        "remote_port": 8123,
        "remote_ingress_host": "codex.example.com",
        "token_file": "~/.cmux-win/ws-token",
        "default_remote_cwd": "/workspace",
        "shell": "powershell.exe",
        "shell_profile": "powershell",
        "files_host": "files.example.com",
        "upload_dir": "/tmp/cmux-uploads",
        "restore_sessions": True,
        "restore_history": False,
        "tls": False,
        "active_profile": "default",
        "profiles": [],
    }
    path = DATA_DIR / "config.json"
    if path.exists():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                cfg.update(loaded)
        except Exception:
            pass
    env_map = {
        "CMUX_WIN_PORT": ("port", int),
        "CMUX_WIN_PROXY_PORT": ("proxy_port", int),
        "CMUX_WIN_REMOTE_HOST": ("remote_host", str),
        "CMUX_WIN_REMOTE_PORT": ("remote_port", int),
        "CMUX_WIN_REMOTE_INGRESS_HOST": ("remote_ingress_host", str),
        "CMUX_WIN_TOKEN_FILE": ("token_file", str),
        "CMUX_WIN_DEFAULT_REMOTE_CWD": ("default_remote_cwd", str),
    }
    for env_key, (key, conv) in env_map.items():
        if os.environ.get(env_key):
            try:
                cfg[key] = conv(os.environ[env_key])
            except Exception:
                pass
    return cfg


CFG = load_config()
PORT = int(CFG["port"])
PROXY_PORT = int(CFG["proxy_port"])
RUNNING_PORT = PORT
RUNNING_PROXY_PORT = PROXY_PORT
PROXY_BIND_ERROR = None
CONFIG_FILE = DATA_DIR / "config.json"
CONFIG_KEYS = [
    "port", "proxy_port", "remote_host", "remote_port",
    "remote_ingress_host", "token_file", "default_remote_cwd",
    "shell", "shell_profile", "files_host", "upload_dir", "restore_sessions",
    "active_profile", "profiles", "tls", "restore_history",
]
REMOTE_HOST = CFG["remote_host"]
REMOTE_PORT = int(CFG["remote_port"])
REMOTE_INGRESS_HOST = CFG["remote_ingress_host"]
FILES_HOST = CFG.get("files_host", "files.example.com")
UPLOAD_DIR = CFG.get("upload_dir", "/tmp/cmux-uploads")
TOKEN_FILE = Path(os.path.expanduser(CFG["token_file"]))
DEFAULT_REMOTE_CWD = CFG["default_remote_cwd"]
SHELL = CFG["shell"]
SHELL_PROFILE = CFG.get("shell_profile", "powershell")
RESTORE_SESSIONS = bool(CFG.get("restore_sessions", True))

SHELL_PROFILES = {
    "powershell": {
        "label": "PowerShell",
        "exe": ["powershell.exe"],
        "args": ["-NoLogo"],
        "cmd_args": ["-NoLogo", "-Command"],
    },
    "cmd": {
        "label": "CMD",
        "exe": ["cmd.exe"],
        "args": [],
        "cmd_args": ["/K"],
    },
    "gitbash": {
        "label": "Git Bash",
        "exe": [
            r"C:\Program Files\Git\bin\bash.exe",
            r"D:\soft\Git\bin\bash.exe",
            "bash.exe",
        ],
        "args": ["--login", "-i"],
        "cmd_args": ["-lc"],
    },
    "wsl": {
        "label": "WSL",
        "exe": ["wsl.exe"],
        "args": [],
        "cmd_args": ["bash", "-lc"],
    },
}

logging.basicConfig(
    filename=str(LOG_FILE),
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    encoding="utf-8",
)
log = logging.getLogger("cmux-win")

OSC_STATE_RE = re.compile(r"\x1b\]7501;state=([A-Za-z0-9_]+)([^\x07\x1b]*)(?:\x07|\x1b\\)")
OSC_NOTIFY_RE = re.compile(
    r"\x1b\](?:9;([^\x07\x1b]*)|777;notify;([^;]*);([^\x07\x1b]*)|99;[^;]*;([^\x07\x1b]*))(?:\x07|\x1b\\)"
)
MAX_BUFFER = 512 * 1024
MAX_NOTIFICATIONS = 80

TERMINALS = {}
WORKSPACES = []
NOTIFICATIONS = []
ACTIVE_WORKSPACE = None
RECOVERY_NOTE = ""
STATE_WS = set()
STATE_LOCK = asyncio.Lock()


def new_id(prefix):
    return prefix + uuid.uuid4().hex[:8]


DEFAULT_TEMPLATES = [
    {
        "id": "codex-shell",
        "name": "Codex + 终端",
        "description": "左侧远程 Codex，右侧本地 PowerShell",
        "icon": "zap",
        "layout": {
            "type": "split",
            "dir": "row",
            "ratio": 0.5,
            "a": {
                "type": "leaf",
                "tabs": [
                    {"kind": "codex", "remote_cwd": "{remote_cwd}", "title": "Codex · {remote_cwd}"}
                ],
                "active": 0,
            },
            "b": {
                "type": "leaf",
                "tabs": [{"kind": "shell", "title": "PowerShell"}],
                "active": 0,
            },
        },
    },
]


def load_templates():
    if not TEMPLATES_FILE.exists():
        save_templates(DEFAULT_TEMPLATES)
        return list(DEFAULT_TEMPLATES)
    try:
        data = json.loads(TEMPLATES_FILE.read_text(encoding="utf-8"))
        tpls = data.get("templates") if isinstance(data, dict) else data
        if not isinstance(tpls, list):
            tpls = []
        return tpls
    except Exception as e:
        log.warning("load templates failed: %s", e)
        return list(DEFAULT_TEMPLATES)


def save_templates(templates):
    try:
        tmp = TEMPLATES_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps({"templates": templates}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        tmp.replace(TEMPLATES_FILE)
    except Exception as e:
        log.warning("save templates failed: %s", e)


def resolve_placeholders(val, remote_cwd):
    if not isinstance(val, str):
        return val
    return val.replace("{remote_cwd}", DEFAULT_REMOTE_CWD if remote_cwd is None else remote_cwd)


def remote_profiles(cfg=None):
    if cfg is None:
        cfg = CFG
        default = RemoteProfile("default", "默认服务器", remote_host=REMOTE_HOST, remote_port=REMOTE_PORT,
                                remote_ingress_host=REMOTE_INGRESS_HOST, token_file=str(TOKEN_FILE),
                                default_remote_cwd=DEFAULT_REMOTE_CWD, files_host=FILES_HOST,
                                upload_dir=UPLOAD_DIR, tls=cfg.get("tls", False))
    else:
        keys = ("remote_host", "remote_port", "remote_ingress_host", "token_file",
                "default_remote_cwd", "files_host", "upload_dir", "tls")
        default = RemoteProfile.parse(dict(id="default", name="默认服务器", **{k: cfg[k] for k in keys}))
    return parse_profiles(cfg, default)


def get_profile(profile_id=None):
    if profile_id is None:
        profile_id = CFG.get("active_profile", "default")
    if not isinstance(profile_id, str) or profile_id not in (profiles := remote_profiles()):
        raise ValueError("服务器不存在，请检查配置")
    return profiles[profile_id]


def instantiate_tab(tab, ws_id, remote_cwd, pending, profile_id=None):
    kind = tab.get("kind", "codex")
    title = resolve_placeholders(tab.get("title"), remote_cwd) or None
    shell_pid = tab.get("shell_profile")
    if kind in ("codex", "ssh"):
        rc = tab.get("remote_cwd", "{remote_cwd}")
        if rc:
            rc = resolve_placeholders(rc, remote_cwd)
        spec = terminal_spec(kind, rc, None, title, profile_id=tab.get("profile_id", profile_id))
    elif kind == "shell":
        spec = terminal_spec("shell", None, None, title, shell_pid,
                             local_cwd=tab.get("local_cwd"), wsl_distro=tab.get("wsl_distro"))
    elif kind == "custom":
        cmd = resolve_placeholders(tab.get("command") or "", remote_cwd)
        spec = terminal_spec("custom", None, cmd, title, shell_pid,
                             local_cwd=tab.get("local_cwd"), wsl_distro=tab.get("wsl_distro"))
    else:
        raise ValueError("unknown tab kind: " + str(kind))
    if title:
        spec["title"] = title
    t = Terminal(spec, ws_id)
    pending[t.id] = t
    return t.id


def instantiate_layout(node, ws_id, remote_cwd, pending, profile_id=None):
    if not isinstance(node, dict):
        return None
    if node.get("type") == "split":
        a = instantiate_layout(node.get("a"), ws_id, remote_cwd, pending, profile_id)
        b = instantiate_layout(node.get("b"), ws_id, remote_cwd, pending, profile_id)
        if a is None:
            return b
        if b is None:
            return a
        ratio = float(node.get("ratio", 0.5))
        return {
            "type": "split",
            "id": new_id("s-"),
            "dir": "col" if node.get("dir") == "col" else "row",
            "ratio": max(0.1, min(0.9, ratio)),
            "a": a,
            "b": b,
        }
    tabs = []
    for tab in node.get("tabs", []) or []:
        if not isinstance(tab, dict):
            continue
        tabs.append(instantiate_tab(tab, ws_id, remote_cwd, pending, profile_id))
    if not tabs:
        return None
    active = node.get("active", 0)
    try:
        active = max(0, min(len(tabs) - 1, int(active)))
    except Exception:
        active = 0
    return {"type": "leaf", "id": new_id("p-"), "tabs": tabs, "active": active}


def create_workspace_from_template(tpl, remote_cwd, loop, profile_id=None):
    spec = tpl.get("layout")
    if not spec:
        raise ValueError("模板缺少 layout")
    wid = new_id("w-")
    pending = {}
    layout = instantiate_layout(spec, wid, remote_cwd, pending, profile_id)
    if layout is None:
        raise ValueError("模板没有可用终端")
    ws = {
        "id": wid,
        "name": resolve_placeholders(tpl.get("name") or "模板", remote_cwd),
        "created_at": time.time(),
        "layout": layout,
    }
    # Validate the entire layout before starting any commands. Publish it only
    # once every PTY is ready, so a partial failure cannot orphan siblings.
    try:
        for term in pending.values():
            term.start(loop)
    except Exception:
        for term in pending.values():
            term.close()
        raise
    TERMINALS.update(pending)
    WORKSPACES.append(ws)
    first_tid = None
    for lf in iter_leaves(layout):
        if lf.get("tabs"):
            first_tid = lf["tabs"][lf.get("active", 0)]
            break
    return ws, first_tid


def terminal_to_tab_spec(t):
    spec = dict(t.spec)
    tab = {"kind": spec.get("kind", "custom"), "title": spec.get("title") or t.title}
    if spec.get("kind") in ("ssh", "codex"):
        tab["profile_id"] = spec.get("profile_id", "default")
        tab["remote_cwd"] = spec.get("remote_cwd", "")
    if spec.get("kind") == "custom":
        tab["command"] = spec.get("command", "")
    if spec.get("shell_profile"):
        tab["shell_profile"] = spec.get("shell_profile")
    for key in ("local_cwd", "wsl_distro"):
        if spec.get(key):
            tab[key] = spec[key]
    return tab


def layout_to_template(node):
    if not node:
        return None
    if node.get("type") == "leaf":
        tabs = []
        for tid in node.get("tabs", []):
            t = TERMINALS.get(tid)
            if t and t.kind != "task":
                tabs.append(terminal_to_tab_spec(t))
        if not tabs:
            return None
        return {"type": "leaf", "tabs": tabs, "active": min(node.get("active", 0), len(tabs) - 1)}
    a = layout_to_template(node.get("a"))
    b = layout_to_template(node.get("b"))
    if a is None:
        return b
    if b is None:
        return a
    return {
        "type": "split",
        "dir": "col" if node.get("dir") == "col" else "row",
        "ratio": node.get("ratio", 0.5),
        "a": a,
        "b": b,
    }


def find_codex_argv():
    if not os.environ.get("CMUX_WIN_CODEX_JS") and (native := shutil.which("codex.exe")):
        return [native]
    node = os.environ.get("CMUX_WIN_NODE") or shutil.which("node")
    home = Path.home()
    candidates = []
    env_js = os.environ.get("CMUX_WIN_CODEX_JS")
    if env_js:
        candidates.append(Path(env_js))
    if node:
        node_dir = Path(node).resolve().parent
        candidates.append(node_dir / "node_modules" / "@openai" / "codex" / "bin" / "codex.js")
    candidates.extend([
        home / "AppData" / "Local" / "Programs" / "Codex" / "node_modules" / "@openai" / "codex" / "bin" / "codex.js",
        home / "AppData" / "Roaming" / "npm" / "node_modules" / "@openai" / "codex" / "bin" / "codex.js",
        home / ".npm-global" / "lib" / "node_modules" / "@openai" / "codex" / "bin" / "codex.js",
    ])
    if not node:
        for cand in (shutil.which("node.exe"), str(Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "nodejs" / "node.exe")):
            if cand and Path(cand).exists():
                node = cand
                break
    for cand in candidates:
        if cand.exists() and node:
            return [node, str(cand)]
    exe = shutil.which("codex")
    if exe:
        return [exe]
    raise RuntimeError("codex not found in PATH")


def resolve_shell_profile(pid=None):
    pid = pid or SHELL_PROFILE or "powershell"
    return pid if pid in SHELL_PROFILES else "powershell"


def resolve_shell_exe(pid=None):
    prof = SHELL_PROFILES[resolve_shell_profile(pid)]
    for cand in prof["exe"]:
        if os.path.isabs(cand):
            if os.path.exists(cand):
                return cand
        else:
            found = shutil.which(cand)
            if found:
                return found
    raise RuntimeError(prof["label"] + " 不可用")


WSL_AVAILABLE_CACHE = None


def wsl_available():
    global WSL_AVAILABLE_CACHE
    if WSL_AVAILABLE_CACHE is not None:
        return WSL_AVAILABLE_CACHE
    ok = False
    if os.name == "nt":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Lxss") as key:
                ok = winreg.QueryInfoKey(key)[0] > 0
        except Exception:
            ok = False
    WSL_AVAILABLE_CACHE = ok
    return ok


def shell_profiles_info():
    out = []
    for pid, prof in SHELL_PROFILES.items():
        try:
            resolve_shell_exe(pid)
            available = True
        except Exception:
            available = False
        if available and pid == "wsl":
            available = wsl_available()
        out.append({"id": pid, "label": prof["label"], "available": available})
    return out

def terminal_spec(kind, remote_cwd=None, command=None, title=None, shell_profile=None, profile_id=None, local_cwd=None, wsl_distro=None):
    if kind in ("codex", "ssh"):
        profile = get_profile(profile_id)
        cwd = (remote_cwd or profile.default_remote_cwd or ("/" if kind == "codex" else "")).strip()
        if cwd and not cwd.startswith("/"):
            raise ValueError("远端目录必须是绝对路径")
        label = "SSH" if kind == "ssh" else "Codex"
        spec = {
            "kind": kind, "profile_id": profile.id, "binding": profile.binding(kind),
            "remote_cwd": cwd,
            "title": title or f"{label} · {cwd or profile.ssh_target}",
            "subtitle": f"{profile.ssh_target if kind == 'ssh' else profile.remote_host} · {cwd or '~'}",
        }
        if kind == "ssh" and profile.tmux:
            spec["tmux_session"] = "cmux-" + uuid.uuid4().hex
        return spec
    if kind == "shell":
        pid = resolve_shell_profile(shell_profile)
        prof = SHELL_PROFILES[pid]
        return {
            "kind": "shell",
            "shell_profile": pid,
            **workbench.directory_options(pid, local_cwd, wsl_distro),
            "title": title or wsl_distro or prof["label"],
            "subtitle": local_cwd or "本机 · " + prof["label"],
        }
    if kind == "custom":
        cmd = (command or "").strip()
        if not cmd:
            raise ValueError("命令不能为空")
        pid = resolve_shell_profile(shell_profile)
        prof = SHELL_PROFILES[pid]
        return {
            "kind": "custom",
            "shell_profile": pid,
            **workbench.directory_options(pid, local_cwd, wsl_distro),
            "command": cmd,
            "title": title or cmd[:40],
            "subtitle": "本机 · " + prof["label"] + " · 自定义",
        }
    raise ValueError("未知类型")


def argv_from_spec(spec):
    kind = spec["kind"]
    if kind == "task":
        return workspace_tasks.task_argv(spec)
    if kind == "ssh":
        profile = get_profile(spec["profile_id"])
        return profile.ssh(cwd=spec.get("remote_cwd"), session=spec.get("tmux_session"))
    if kind == "codex":
        if PROXY_BIND_ERROR:
            raise RuntimeError(PROXY_BIND_ERROR)
        base = find_codex_argv()
        cwd = spec.get("remote_cwd") or DEFAULT_REMOTE_CWD
        args = ["--remote", f"ws://127.0.0.1:{PROXY_PORT}", "--remote-auth-token-env", ROUTE_ENV, "-C", cwd]
        thread_id = spec.get("thread_id")
        if spec.get("thread_empty"):
            return base + args
        if valid_thread_id(thread_id):
            return base + ["resume", thread_id] + args
        # Older state files have no identity. Let the user pick instead of
        # attaching every tab in a directory to the most recently used one.
        return base + (["resume"] if spec.get("_resume") else []) + args
    if kind == "shell":
        pid = resolve_shell_profile(spec.get("shell_profile"))
        prof = SHELL_PROFILES[pid]
        return [resolve_shell_exe(pid)] + workbench.shell_args(spec) + prof["args"]
    if kind == "custom":
        pid = resolve_shell_profile(spec.get("shell_profile"))
        prof = SHELL_PROFILES[pid]
        return [resolve_shell_exe(pid)] + workbench.shell_args(spec) + prof["cmd_args"] + [spec.get("command", "")]
    raise ValueError("未知类型")


RECONNECT_DELAYS = (1, 2, 4, 8, 16)


class Terminal:
    def __init__(self, spec, workspace_id, tid=None, created_at=None):
        self.id = tid or new_id("t-")
        self.spec = spec
        self.kind = spec["kind"]
        if self.kind in ("codex", "ssh"):
            spec.setdefault("profile_id", "default")
        self.profile = None
        self.retries = 0
        self.retry_task = None
        self.upstream_lost = False
        self.dimensions = (35, 130)
        self.title = spec["title"]
        self.subtitle = spec.get("subtitle", "")
        self.workspace_id = workspace_id
        self.created_at = created_at or time.time()
        self.alive = False
        self.route = None
        self.state = "idle"
        self.state_detail = ""
        self.buffer = bytearray()
        self.history_dirty = False
        self.saved_history = ""
        self.preview = workbench.PreviewHints()
        self.subscribers = set()
        self.lock = asyncio.Lock()
        self.scan_tail = ""
        self.notify_tail = ""
        self.pending_notifications = []
        self.queue = None
        self.pty = None

    def meta(self):
        return {
            "id": self.id,
            "workspace_id": self.workspace_id,
            "title": self.title,
            "kind": self.kind,
            "subtitle": self.subtitle,
            "alive": self.alive,
            "state": self.state,
            "state_detail": self.state_detail,
            "created_at": self.created_at,
            "preview_urls": self.preview.urls,
            "spec": {k: v for k, v in self.spec.items() if not k.startswith("_")},
        }

    def snapshot_history(self):
        if not CFG.get("restore_history"):
            self.saved_history = ""
        elif self.history_dirty or not self.saved_history:
            self.saved_history = workbench.encode_history(self.buffer)
            self.history_dirty = False
        return self.saved_history

    def start(self, loop, *, retry=False):
        if not retry:
            self.retries = 0
        if self.kind in ("codex", "ssh"):
            profile = get_profile(self.spec["profile_id"])
            binding = profile.binding(self.kind)
            if self.spec.setdefault("binding", binding) != binding:
                raise ValueError("原服务器地址或连接方式已变更，已停止恢复")
            self.profile = profile
        self.upstream_lost = False
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env["CMUX_WIN"] = "1"
        if self.kind == "codex":
            env[ROUTE_ENV] = uuid.uuid4().hex
        if self.kind == "task":
            env["PORT"] = str(self.spec["env_port"])
        self.preview = workbench.PreviewHints()
        cwd = self.spec.get("local_cwd") if self.spec.get("shell_profile") != "wsl" else None
        self.pty = PtyProcess.spawn(
            argv_from_spec(self.spec),
            cwd=cwd or os.path.expanduser("~"),
            env=env,
            dimensions=self.dimensions,
        )
        if self.kind == "codex":
            self.route = env[ROUTE_ENV]
        self.alive = True
        self.started_at = time.monotonic()
        self.state = "idle"
        self.state_detail = ""
        self.queue = asyncio.Queue()
        try:
            threading.Thread(target=self._reader, args=(loop, self.pty, self.queue), daemon=True).start()
            loop.create_task(self._pump(self.queue))
        except Exception:
            self.close()
            raise

    def _reader(self, loop, pty, queue):
        try:
            while True:
                try:
                    data = pty.read(4096)
                except EOFError:
                    break
                except Exception:
                    break
                if not data:
                    break
                if isinstance(data, str):
                    data = data.encode("utf-8", errors="replace")
                loop.call_soon_threadsafe(queue.put_nowait, data)
        finally:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, None)
            except Exception:
                pass

    async def _pump(self, queue):
        while True:
            chunk = await queue.get()
            if queue is not self.queue:
                return
            if chunk is None:
                break
            self.history_dirty = True
            self.buffer.extend(chunk)
            if len(self.buffer) > MAX_BUFFER:
                del self.buffer[: len(self.buffer) - MAX_BUFFER]
            state_changed = self._scan_state(chunk)
            hints_changed = self.preview.observe(chunk)
            self._scan_notifications(chunk)
            pending = list(self.pending_notifications)
            self.pending_notifications.clear()
            async with self.lock:
                dead = []
                for ws in list(self.subscribers):
                    try:
                        await ws.send_bytes(chunk)
                    except Exception:
                        dead.append(ws)
                for ws in dead:
                    self.subscribers.discard(ws)
            if state_changed:
                await on_terminal_state(self)
            elif hints_changed:
                await broadcast_terminal(self, notify=False)
            for item in pending:
                await push_notification(item.get("title"), item.get("message"), t=self, state="notify")
        self.alive = False
        self.route = None
        disconnected = self.kind == "ssh" and getattr(self.pty, "exitstatus", None) == 255
        if self.kind == "codex" and self.upstream_lost and valid_thread_id(self.spec.get("thread_id")):
            disconnected = True
        if disconnected:
            if time.monotonic() - self.started_at >= 60:
                self.retries = 0
            self.retry_task = asyncio.create_task(self._reconnect())
        else:
            self.state = "exited"
            await broadcast_terminal(self, notify=False)

    async def _reconnect(self):
        try:
            while self.retries < len(RECONNECT_DELAYS):
                delay = RECONNECT_DELAYS[self.retries]
                self.retries += 1
                self.state = "reconnecting"
                self.state_detail = f"连接中断，{delay} 秒后重试 ({self.retries}/{len(RECONNECT_DELAYS)})"
                await broadcast_terminal(self, notify=False)
                await asyncio.sleep(delay)
                try:
                    self.start(asyncio.get_running_loop(), retry=True)
                    break
                except (OSError, RuntimeError, ValueError):
                    continue
            else:
                self.state = "failed"
                self.state_detail = "自动重连失败，请检查服务器和身份验证后重试"
        finally:
            if self.retry_task is asyncio.current_task():
                self.retry_task = None
        await broadcast_terminal(self, notify=False)

    def _scan_state(self, chunk):
        self.scan_tail += chunk.decode("utf-8", errors="ignore")
        if len(self.scan_tail) > 8192:
            self.scan_tail = self.scan_tail[-8192:]
        matches = list(OSC_STATE_RE.finditer(self.scan_tail))
        if not matches:
            return False
        m = matches[-1]
        state = m.group(1)
        detail = m.group(2).strip()
        if state == "clear":
            state = "idle"
        if state == self.state and detail == self.state_detail:
            return False
        self.state = state
        self.state_detail = detail
        return True

    def _scan_notifications(self, chunk):
        self.notify_tail += chunk.decode("utf-8", errors="ignore")
        while True:
            m = OSC_NOTIFY_RE.search(self.notify_tail)
            if not m:
                if len(self.notify_tail) > 4096:
                    self.notify_tail = self.notify_tail[-2048:]
                break
            if m.group(1) is not None:
                title, message = "终端通知", m.group(1).strip()
            elif m.group(2) is not None:
                title, message = (m.group(2).strip() or "终端通知"), (m.group(3) or "").strip()
            else:
                title, message = "终端通知", (m.group(4) or "").strip()
            self.pending_notifications.append({"title": title, "message": message})
            self.notify_tail = self.notify_tail[m.end():]

    def write(self, data):
        if not self.alive or not self.pty:
            return
        try:
            self.pty.write(data)
        except Exception as e:
            log.info("write failed %s: %s", self.id, e)

    def resize(self, cols, rows):
        self.dimensions = (int(rows), int(cols))
        if not self.alive or not self.pty:
            return
        try:
            self.pty.setwinsize(int(rows), int(cols))
        except Exception:
            pass

    def close(self):
        if self.retry_task:
            self.retry_task.cancel()
            self.retry_task = None
        self.alive = False
        self.route = None
        self.queue = None
        if self.pty:
            try:
                self.pty.terminate(force=True)
            except Exception:
                pass
            self.pty = None


def leaf(tid, pane_id=None):
    return {"type": "leaf", "id": pane_id or new_id("p-"), "tabs": [tid], "active": 0}


def iter_leaves(node):
    if not node:
        return
    if node.get("type") == "leaf":
        yield node
        return
    yield from iter_leaves(node.get("a"))
    yield from iter_leaves(node.get("b"))


def find_leaf(node, pane_id):
    for lf in iter_leaves(node):
        if lf["id"] == pane_id:
            return lf
    return None


def replace_leaf(node, pane_id, new_node):
    if not node:
        return new_node
    if node.get("type") == "leaf":
        return new_node if node["id"] == pane_id else node
    node["a"] = replace_leaf(node.get("a"), pane_id, new_node)
    node["b"] = replace_leaf(node.get("b"), pane_id, new_node)
    return node


def remove_leaf(node, pane_id):
    if not node:
        return None
    if node.get("type") == "leaf":
        return None if node["id"] == pane_id else node
    left = remove_leaf(node.get("a"), pane_id)
    right = remove_leaf(node.get("b"), pane_id)
    if left is None:
        return right
    if right is None:
        return left
    node["a"] = left
    node["b"] = right
    return node


def find_split(node, split_id):
    if not node:
        return None
    if node.get("type") == "split":
        if node["id"] == split_id:
            return node
        return find_split(node["a"], split_id) or find_split(node["b"], split_id)
    return None


def workspace_by_id(wid):
    for ws in WORKSPACES:
        if ws["id"] == wid:
            return ws
    return None


def locate_terminal(tid):
    for ws in WORKSPACES:
        for lf in iter_leaves(ws.get("layout")):
            if tid in lf["tabs"]:
                return ws, lf
    return None, None


def create_workspace(kind, remote_cwd=None, command=None, title=None, loop=None, shell_profile=None, profile_id=None, local_cwd=None, wsl_distro=None):
    spec = terminal_spec(kind, remote_cwd, command, title, shell_profile, profile_id, local_cwd, wsl_distro)
    wid = new_id("w-")
    t = Terminal(spec, wid)
    t.start(loop)
    TERMINALS[t.id] = t
    ws = {
        "id": wid,
        "name": spec["title"],
        "created_at": time.time(),
        "layout": leaf(t.id),
    }
    WORKSPACES.append(ws)
    return ws, t


def add_terminal_to_workspace(ws, pane_id, kind, remote_cwd=None, command=None, title=None, loop=None, shell_profile=None, profile_id=None, local_cwd=None, wsl_distro=None):
    spec = terminal_spec(kind, remote_cwd, command, title, shell_profile, profile_id, local_cwd, wsl_distro)
    t = Terminal(spec, ws["id"])
    t.start(loop)
    TERMINALS[t.id] = t
    layout = ws.get("layout")
    target = find_leaf(layout, pane_id) if pane_id else None
    if target is None:
        leaves = list(iter_leaves(layout))
        if leaves:
            target = leaves[0]
    if target is None:
        ws["layout"] = leaf(t.id)
    else:
        target["tabs"].append(t.id)
        target["active"] = len(target["tabs"]) - 1
    return t


def split_pane(ws, pane_id, direction, kind, remote_cwd=None, command=None, title=None, loop=None, shell_profile=None, profile_id=None, local_cwd=None, wsl_distro=None):
    layout = ws.get("layout")
    target = find_leaf(layout, pane_id) if pane_id else None
    if target is None:
        leaves = list(iter_leaves(layout))
        target = leaves[0] if leaves else None
    if target is None:
        return add_terminal_to_workspace(ws, None, kind, remote_cwd, command, title, loop, shell_profile,
                                         profile_id, local_cwd, wsl_distro)
    spec = terminal_spec(kind, remote_cwd, command, title, shell_profile, profile_id, local_cwd, wsl_distro)
    t = Terminal(spec, ws["id"])
    t.start(loop)
    TERMINALS[t.id] = t
    new_leaf = leaf(t.id)
    split = {
        "type": "split",
        "id": new_id("s-"),
        "dir": "col" if direction in ("col", "down", "v") else "row",
        "ratio": 0.5,
        "a": target,
        "b": new_leaf,
    }
    ws["layout"] = replace_leaf(layout, target["id"], split)
    return t


def close_terminal(tid):
    t = TERMINALS.pop(tid, None)
    if t:
        t.close()
    for ws in WORKSPACES:
        for lf in list(iter_leaves(ws.get("layout"))):
            if tid in lf["tabs"]:
                idx = lf["tabs"].index(tid)
                lf["tabs"].pop(idx)
                if not lf["tabs"]:
                    ws["layout"] = remove_leaf(ws["layout"], lf["id"])
                elif lf["active"] >= len(lf["tabs"]):
                    lf["active"] = len(lf["tabs"]) - 1
                elif idx < lf["active"]:
                    lf["active"] -= 1
                return ws


def close_pane(ws, pane_id):
    lf = find_leaf(ws.get("layout"), pane_id)
    if not lf:
        return
    for tid in list(lf["tabs"]):
        t = TERMINALS.pop(tid, None)
        if t:
            t.close()
    ws["layout"] = remove_leaf(ws.get("layout"), pane_id)


def close_workspace(wid):
    ws = workspace_by_id(wid)
    if not ws:
        return
    tids = []
    for lf in iter_leaves(ws.get("layout")):
        tids.extend(lf["tabs"])
    for tid in tids:
        t = TERMINALS.pop(tid, None)
        if t:
            t.close()
    WORKSPACES.remove(ws)


def save_state():
    data = {
        "active_workspace": ACTIVE_WORKSPACE,
        "workspaces": WORKSPACES,
        "terminals": {tid: {
            "spec": {k: v for k, v in t.spec.items() if not k.startswith("_")},
            "created_at": t.created_at,
            "workspace_id": t.workspace_id,
            **({"history": t.snapshot_history()} if CFG.get("restore_history") else {}),
        } for tid, t in TERMINALS.items()},
        "notifications": NOTIFICATIONS[-MAX_NOTIFICATIONS:],
    }
    try:
        workbench.save_snapshot(STATE_FILE, data)
    except Exception as e:
        log.warning("save state failed: %s", e)


def load_state(loop):
    global ACTIVE_WORKSPACE, RECOVERY_NOTE
    if not RESTORE_SESSIONS:
        return
    RECOVERY_NOTE = ""
    data, backup = workbench.read_snapshot(STATE_FILE)
    if data is None:
        if STATE_FILE.exists():
            RECOVERY_NOTE = "会话文件无法读取，请检查数据目录。已保留损坏的文件。"
            try:
                STATE_FILE.replace(STATE_FILE.with_name("state.invalid-" + str(time.time_ns()) + ".json"))
            except OSError:
                log.warning("Could not move invalid workspace state")
        return
    if backup:
        RECOVERY_NOTE = "会话文件异常，已从上一次有效快照恢复。"
    global WORKSPACES, NOTIFICATIONS
    WORKSPACES = data.get("workspaces", []) or []
    NOTIFICATIONS = data.get("notifications", []) or []
    saved_terms = data.get("terminals", {}) or {}
    for ws in WORKSPACES:
        for lf in iter_leaves(ws.get("layout")):
            restored_tabs = []
            for tid in lf.get("tabs", []):
                rec = saved_terms.get(tid)
                if not rec:
                    continue
                spec = rec.get("spec")
                if not spec:
                    continue
                spec = dict(spec)
                if spec.get("kind") == "codex":
                    spec["_resume"] = True
                try:
                    t = Terminal(spec, ws["id"], tid=tid, created_at=rec.get("created_at"))
                except (KeyError, TypeError) as e:
                    log.warning("invalid saved terminal %s: %s", tid, e)
                    continue
                if CFG.get("restore_history"):
                    t.buffer.extend(workbench.decode_history(rec.get("history")))
                if t.kind in ("custom", "task"):
                    t.state = "paused"
                else:
                    try:
                        t.start(loop)
                    except Exception as e:
                        t.state = "failed"
                        t.state_detail = str(e)
                        log.warning("restore terminal %s failed: %s", tid, e)
                TERMINALS[tid] = t
                restored_tabs.append(tid)
            lf["tabs"] = restored_tabs
            if restored_tabs:
                lf["active"] = min(lf.get("active", 0), len(restored_tabs) - 1)
        pruned = prune_empty(ws.get("layout"))
        ws["layout"] = pruned
    active = workspace_by_id(data.get("active_workspace"))
    ACTIVE_WORKSPACE = active["id"] if active else (WORKSPACES[0]["id"] if WORKSPACES else None)


def prune_empty(node):
    if not node:
        return None
    if node.get("type") == "leaf":
        return node if node.get("tabs") else None
    a = prune_empty(node.get("a"))
    b = prune_empty(node.get("b"))
    if a is None:
        return b
    if b is None:
        return a
    node["a"] = a
    node["b"] = b
    return node


async def broadcast_state():
    text = json.dumps({"type": "state", "state": build_snapshot()}, ensure_ascii=False)
    dead = []
    for ws in list(STATE_WS):
        try:
            await ws.send_str(text)
        except Exception:
            dead.append(ws)
    for ws in dead:
        STATE_WS.discard(ws)


async def broadcast_event(evt):
    text = json.dumps(evt, ensure_ascii=False)
    dead = []
    for ws in list(STATE_WS):
        try:
            await ws.send_str(text)
        except Exception:
            dead.append(ws)
    for ws in dead:
        STATE_WS.discard(ws)


async def push_notification(title, message, t=None, state="notify"):
    ws = None
    if t is not None:
        ws, _ = locate_terminal(t.id)
    if ws is None and ACTIVE_WORKSPACE:
        ws = workspace_by_id(ACTIVE_WORKSPACE)
    n = {
        "id": new_id("n-"),
        "ts": time.time(),
        "terminal_id": t.id if t is not None else None,
        "workspace_id": ws["id"] if ws else (t.workspace_id if t else None),
        "workspace_name": ws["name"] if ws else "",
        "state": state,
        "title": title or "通知",
        "detail": message or "",
    }
    NOTIFICATIONS.append(n)
    if len(NOTIFICATIONS) > MAX_NOTIFICATIONS:
        del NOTIFICATIONS[: len(NOTIFICATIONS) - MAX_NOTIFICATIONS]
    save_state()
    await broadcast_event({"type": "notify", "notification": n})
    return n


async def broadcast_terminal(t, notify=True):
    await broadcast_event({"type": "terminal", "terminal": t.meta()})
    if notify and t.state in ("blocked", "done"):
        n = await push_notification(t.title, t.state_detail, t=t, state=t.state)
        if n:
            n["state"] = t.state


async def on_terminal_state(t):
    await broadcast_terminal(t, notify=True)


def build_snapshot():
    return {
        "workspaces": WORKSPACES,
        "terminals": {tid: t.meta() for tid, t in TERMINALS.items()},
        "notifications": NOTIFICATIONS[-MAX_NOTIFICATIONS:],
        "active_workspace": ACTIVE_WORKSPACE,
    }


async def index(request):
    return web.FileResponse(STATIC_DIR / "index.html")


async def favicon(request):
    return web.FileResponse(APP_DIR / "cmux-win.ico")


def config_payload(proxy=None):
    restart_fields = []
    if int(CFG["port"]) != RUNNING_PORT:
        restart_fields.append("port")
    if int(CFG["proxy_port"]) != RUNNING_PROXY_PORT:
        restart_fields.append("proxy_port")
    return {
        "config": {k: CFG.get(k) for k in CONFIG_KEYS},
        "config_file": str(CONFIG_FILE),
        "running_port": RUNNING_PORT,
        "running_proxy_port": RUNNING_PROXY_PORT,
        "restart_required": bool(restart_fields),
        "restart_fields": restart_fields,
        "token_exists": TOKEN_FILE.exists(),
        "shell_profiles": shell_profiles_info(),
    }


def apply_runtime_config(new_cfg, proxy=None):
    global CFG, REMOTE_HOST, REMOTE_PORT, REMOTE_INGRESS_HOST
    global TOKEN_FILE, DEFAULT_REMOTE_CWD, SHELL, RESTORE_SESSIONS
    global FILES_HOST, UPLOAD_DIR, SHELL_PROFILE
    CFG.update(new_cfg)
    REMOTE_HOST = str(CFG["remote_host"])
    REMOTE_PORT = int(CFG["remote_port"])
    REMOTE_INGRESS_HOST = str(CFG["remote_ingress_host"])
    TOKEN_FILE = Path(os.path.expanduser(str(CFG["token_file"])))
    DEFAULT_REMOTE_CWD = str(CFG["default_remote_cwd"])
    SHELL = str(CFG["shell"])
    SHELL_PROFILE = resolve_shell_profile(CFG.get("shell_profile"))
    FILES_HOST = str(CFG.get("files_host") or "files.example.com")
    UPLOAD_DIR = str(CFG.get("upload_dir") or "/tmp/cmux-uploads")
    RESTORE_SESSIONS = bool(CFG.get("restore_sessions", True))
    if proxy is not None:
        proxy.reload_token()


def save_config_file(cfg):
    data = {k: cfg.get(k) for k in CONFIG_KEYS}
    tmp = CONFIG_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(CONFIG_FILE)


async def api_config(request):
    if request.method == "GET":
        return web.json_response(config_payload(request.app.get(PROXY_KEY)))
    data = await request.json()
    new_cfg = dict(CFG)
    for key in CONFIG_KEYS:
        if key in data:
            new_cfg[key] = data[key]
    try:
        new_cfg["port"] = int(new_cfg["port"])
        new_cfg["proxy_port"] = int(new_cfg["proxy_port"])
        new_cfg["remote_port"] = int(new_cfg["remote_port"])
    except Exception:
        return web.json_response({"error": "端口必须是数字"}, status=400)
    for key in ("port", "proxy_port", "remote_port"):
        if not (1 <= new_cfg[key] <= 65535):
            return web.json_response({"error": f"{key} 必须在 1-65535"}, status=400)
    if new_cfg["port"] == new_cfg["proxy_port"]:
        return web.json_response({"error": "本地服务端口与 WS 代理端口不能相同"}, status=400)
    for key in ("remote_host", "remote_ingress_host", "token_file", "default_remote_cwd", "shell", "shell_profile", "files_host", "upload_dir"):
        new_cfg[key] = str(new_cfg.get(key) or "").strip()
        if not new_cfg[key]:
            return web.json_response({"error": f"{key} 不能为空"}, status=400)
    if not new_cfg["default_remote_cwd"].startswith("/"):
        return web.json_response({"error": "default_remote_cwd 必须是绝对路径"}, status=400)
    if not new_cfg["upload_dir"].startswith("/"):
        return web.json_response({"error": "upload_dir 必须是绝对路径"}, status=400)
    if new_cfg["shell_profile"] not in SHELL_PROFILES:
        return web.json_response({"error": "shell_profile 必须是 " + " / ".join(SHELL_PROFILES)}, status=400)
    new_cfg["restore_sessions"] = bool(new_cfg.get("restore_sessions", True))
    if not isinstance(new_cfg["restore_history"], bool):
        return web.json_response({"error": "终端历史设置无效"}, status=400)
    if new_cfg["restore_history"] and sys.platform != "win32":
        return web.json_response({"error": "加密历史仅在 Windows 可用"}, status=400)
    try:
        profiles = remote_profiles(new_cfg)
    except ValueError as e:
        return web.json_response({"error": str(e)}, status=400)
    for term in TERMINALS.values():
        if not term.profile:
            continue
        profile = profiles.get(term.profile.id)
        if not profile or any(
                getattr(profile, key) != getattr(term.profile, key)
                for key in ("ssh_target", "ssh_port", "tmux", "integration", "remote_host", "remote_port",
                            "remote_ingress_host", "files_host", "tls")):
            return web.json_response({"error": "请先关闭使用该服务器的标签，再修改连接或删除"}, status=409)
    clear_history = CFG.get("restore_history") and not new_cfg["restore_history"]
    save_config_file(new_cfg)
    apply_runtime_config(new_cfg, request.app.get(PROXY_KEY))
    if clear_history:
        save_state()
        STATE_FILE.with_suffix(".backup").unlink(missing_ok=True)
        for term in TERMINALS.values():
            term.saved_history = ""
    for key, item in list(PORT_FORWARDS.items()):
        if item["profile"] != profiles.get(key[0]):
            item["server"].close()
            del PORT_FORWARDS[key]
    payload = config_payload(request.app.get(PROXY_KEY))
    await broadcast_event({"type": "config", "config": payload})
    return web.json_response({"ok": True, **payload})


async def api_select_profile(request):
    data = await request.json()
    try:
        profile = get_profile(data.get("profile_id", ""))
    except ValueError as e:
        return web.json_response({"error": str(e)}, status=400)
    save_config_file(dict(CFG, active_profile=profile.id))
    CFG["active_profile"] = profile.id
    await broadcast_event({"type": "config", "config": config_payload()})
    return web.json_response({"active_profile": profile.id})


async def api_restart(request):
    save_state()
    # os._exit bypasses the normal aiohttp shutdown hooks.
    await request.app.shutdown()
    for t in list(TERMINALS.values()):
        t.close()
    flags = 0
    if os.name == "nt":
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
    subprocess.Popen(
        [sys.executable, "-B", str(APP_DIR / "restart_helper.py")],
        cwd=str(APP_DIR),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
        creationflags=flags,
        close_fds=True,
    )

    async def later():
        await asyncio.sleep(0.3)
        os._exit(0)

    asyncio.create_task(later())
    return web.json_response({"ok": True})


def _safe_filename(name):
    name = os.path.basename(name or "").strip() or "file.bin"
    cleaned = "".join("_" if c in '\\/:*?"<>|' or ord(c) < 32 else c for c in name)
    return cleaned[:180] or "file.bin"


def remote_upload(filename, data, profile):
    if not profile.files_host:
        raise ValueError("该服务器未配置文件服务")
    token = profile.token()
    safe = _safe_filename(filename)
    target = profile.upload_dir.rstrip("/") + "/" + safe
    connection = http.client.HTTPSConnection if profile.tls else http.client.HTTPConnection
    conn = connection(profile.remote_host, profile.remote_port, timeout=180)
    try:
        conn.request(
            "PUT",
            "/upload?path=" + urllib.parse.quote(target, safe="/"),
            body=data,
            headers={
                "Host": profile.files_host,
                "Authorization": "Bearer " + token,
                "Content-Type": "application/octet-stream",
                "Content-Length": str(len(data)),
            },
        )
        resp = conn.getresponse()
        raw = resp.read()
    finally:
        conn.close()
    try:
        body = json.loads(raw.decode("utf-8"))
    except Exception:
        body = {"error": raw.decode("utf-8", errors="ignore")[:200]}
    if resp.status != 200:
        raise RuntimeError(body.get("error") or f"HTTP {resp.status}")
    return body


async def api_upload(request):
    name = request.query.get("name") or "file.bin"
    try:
        profile = get_profile(request.query.get("profile_id"))
        data = await request.read()
    except Exception as e:
        return web.json_response({"error": str(e)}, status=400)
    if not data:
        return web.json_response({"error": "文件为空"}, status=400)
    try:
        res = await asyncio.to_thread(remote_upload, name, data, profile)
    except Exception as e:
        log.warning("upload failed %s: %s", name, e)
        return web.json_response({"error": str(e)}, status=502)
    return web.json_response({"ok": True, "path": res.get("path"), "size": res.get("size", len(data))})


async def api_templates(request):
    tpls = load_templates()
    return web.json_response({"templates": tpls, "file": str(TEMPLATES_FILE)})


async def api_template_from_workspace(request):
    data = await request.json()
    ws = workspace_by_id(data.get("workspace_id"))
    if not ws:
        return web.json_response({"error": "工作区不存在"}, status=404)
    layout = layout_to_template(ws.get("layout"))
    if not layout:
        return web.json_response({"error": "当前工作区没有终端"}, status=400)
    name = (data.get("name") or ws.get("name") or "模板").strip()[:80]
    desc = (data.get("description") or "").strip()[:200]
    tpls = load_templates()
    tpl = {
        "id": new_id("tpl-"),
        "name": name,
        "description": desc,
        "icon": "zap",
        "layout": layout,
    }
    tpls.append(tpl)
    save_templates(tpls)
    return web.json_response({"template": tpl, "templates": tpls})


async def api_template_delete(request):
    tid = request.match_info["tid"]
    tpls = [t for t in load_templates() if t.get("id") != tid]
    save_templates(tpls)
    return web.json_response({"ok": True, "templates": tpls})


async def api_workspace_from_template(request):
    data = await request.json()
    tid = data.get("id")
    tpls = load_templates()
    tpl = next((t for t in tpls if t.get("id") == tid), None)
    if not tpl:
        return web.json_response({"error": "模板不存在"}, status=404)
    try:
        profile = get_profile(data.get("profile_id"))
        remote_cwd = data.get("remote_cwd") or profile.default_remote_cwd
        ws, first_tid = create_workspace_from_template(tpl, remote_cwd, asyncio.get_running_loop(), profile.id)
    except Exception as e:
        return web.json_response({"error": str(e)}, status=400)
    global ACTIVE_WORKSPACE
    ACTIVE_WORKSPACE = ws["id"]
    save_state()
    await broadcast_state()
    return web.json_response({"workspace": ws, "terminal_id": first_tid})


PORT_FORWARDS = {}


async def _pipe(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


async def _preview(reader, writer, profile, remote_port):
    proc = up_w = None
    tasks = []
    try:
        if profile.files_host:
            token = profile.token()
            up_r, up_w = await asyncio.wait_for(asyncio.open_connection(
                profile.remote_host, profile.remote_port, ssl=profile.tls), 15)
            up_w.write((
                f"GET /tunnel?port={remote_port} HTTP/1.1\r\n"
                f"Host: {profile.files_host}\r\n"
                f"Authorization: Bearer {token}\r\n"
                f"Connection: Upgrade\r\nUpgrade: tunnel\r\n\r\n"
            ).encode())
            await up_w.drain()
            head = await asyncio.wait_for(up_r.readuntil(b"\r\n\r\n"), timeout=10)
            if b" 101 " not in head.split(b"\r\n", 1)[0]:
                writer.write(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                await writer.drain()
                return
        else:
            proc = await asyncio.create_subprocess_exec(
                *profile.ssh(forward_port=remote_port), stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            up_r, up_w = proc.stdout, proc.stdin
        tasks = [asyncio.create_task(_pipe(reader, up_w)), asyncio.create_task(_pipe(up_r, writer))]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except Exception as e:
        log.warning("port forward %s failed: %s", remote_port, type(e).__name__)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        writer.close()
        if up_w:
            up_w.close()
        if proc and proc.returncode is None:
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
            await proc.wait()


async def ensure_port_forward(remote_port, profile_id=None):
    profile = get_profile(profile_id)
    if not profile.files_host and not profile.ssh_target:
        raise ValueError("请配置 SSH 或文件服务后再预览")
    key = (profile.id, remote_port)
    if key not in PORT_FORWARDS:
        async def handle_client(reader, writer):
            await _preview(reader, writer, profile, remote_port)

        listener = await asyncio.start_server(handle_client, "127.0.0.1", 0)
        if key in PORT_FORWARDS or profile != remote_profiles().get(profile.id):
            listener.close()
            if key not in PORT_FORWARDS:
                raise ValueError("服务器已变更，请重试")
        else:
            PORT_FORWARDS[key] = {"local_port": listener.sockets[0].getsockname()[1],
                                  "server": listener, "profile": profile}
    return PORT_FORWARDS[key]["local_port"]


async def api_port_forward(request):
    data = await request.json()
    try:
        port = int(data.get("port"))
    except Exception:
        return web.json_response({"error": "端口必须是数字"}, status=400)
    if not (1 <= port <= 65535):
        return web.json_response({"error": "端口范围 1-65535"}, status=400)
    try:
        local_port = await ensure_port_forward(port, data.get("profile_id"))
    except ValueError as e:
        return web.json_response({"error": str(e)}, status=400)
    except Exception as e:
        return web.json_response({"error": str(e)}, status=502)
    return web.json_response({"port": port, "local_port": local_port, "url": f"http://127.0.0.1:{local_port}/"})


async def api_notify(request):
    data = await request.json()
    title = (data.get("title") or "通知").strip()
    message = (data.get("message") or data.get("body") or "").strip()
    t = TERMINALS.get(data.get("terminal_id")) if data.get("terminal_id") else None
    n = await push_notification(title, message, t=t, state="notify")
    return web.json_response({"ok": True, "notification": n})


async def api_ready(request):
    return web.json_response({"app": "cmux-win", "version": VERSION})


async def api_status(request):
    profiles = remote_profiles()
    profile = get_profile()
    remote_ok = None
    default_local = REMOTE_HOST in ("127.0.0.1", "your.remote.host") and (
        REMOTE_INGRESS_HOST == "codex.example.com" and not TOKEN_FILE.is_file())
    public_profiles = [{k: v for k, v in asdict(p).items() if k != "token_file"} for p in profiles.values()]
    if default_local:
        public_profiles[0].update(name="本机", remote_host="", files_host="", default_remote_cwd="")
    if profile.remote_host and not (profile.id == "default" and default_local):
        try:
            _, w = await asyncio.wait_for(asyncio.open_connection(
                profile.remote_host, profile.remote_port, ssl=profile.tls), 2)
            w.close()
            remote_ok = True
        except Exception:
            remote_ok = False
    try:
        codex_argv = find_codex_argv()
    except Exception:
        codex_argv = []
    return web.json_response({
        "ready": True,
        "version": VERSION,
        "remote_ok": remote_ok,
        "profiles": public_profiles,
        "active_profile": profile.id,
        "remote": f"{profile.authority}:{profile.remote_port}" if profile.remote_host else profile.ssh_target,
        "remote_host": profile.remote_host,
        "default_remote_cwd": profile.default_remote_cwd,
        "proxy_port": PROXY_PORT,
        "port": PORT,
        "codex_argv": codex_argv,
        "sessions": len(TERMINALS),
        "workspaces": len(WORKSPACES),
        "config_file": str(CONFIG_FILE),
        "token_file": profile.token_file,
        "files_host": profile.files_host,
        "upload_dir": profile.upload_dir,
        "shell_profile": SHELL_PROFILE,
        "shell_profiles": shell_profiles_info(),
    })


async def api_state(request):
    return web.json_response(build_snapshot())


async def api_workspaces(request):
    data = await request.json()
    try:
        ws, t = create_workspace(
            data.get("kind", "codex"),
            data.get("remote_cwd"),
            data.get("command"),
            data.get("title"),
            asyncio.get_running_loop(),
            data.get("shell_profile"), data.get("profile_id"),
            data.get("local_cwd"), data.get("wsl_distro"),
        )
    except Exception as e:
        return web.json_response({"error": str(e)}, status=400)
    global ACTIVE_WORKSPACE
    ACTIVE_WORKSPACE = ws["id"]
    save_state()
    await broadcast_state()
    return web.json_response({"workspace": ws, "terminal": t.meta()})


async def api_workspace_action(request):
    wid = request.match_info["wid"]
    action = request.match_info["action"]
    ws = workspace_by_id(wid)
    if not ws:
        return web.json_response({"error": "工作区不存在"}, status=404)
    data = await request.json() if request.can_read_body else {}
    try:
        if action == "terminals":
            t = add_terminal_to_workspace(
                ws, data.get("pane_id"), data.get("kind", "codex"),
                data.get("remote_cwd"), data.get("command"), data.get("title"),
                asyncio.get_running_loop(), data.get("shell_profile"), data.get("profile_id"),
                data.get("local_cwd"), data.get("wsl_distro"),
            )
            save_state()
            await broadcast_state()
            return web.json_response({"terminal": t.meta()})
        if action == "split":
            t = split_pane(
                ws, data.get("pane_id"), data.get("dir", "row"), data.get("kind", "codex"),
                data.get("remote_cwd"), data.get("command"), data.get("title"),
                asyncio.get_running_loop(), data.get("shell_profile"), data.get("profile_id"),
                data.get("local_cwd"), data.get("wsl_distro"),
            )
            save_state()
            await broadcast_state()
            return web.json_response({"terminal": t.meta()})
        if action == "rename":
            name = (data.get("name") or "").strip()
            if name:
                ws["name"] = name[:80]
                save_state()
                await broadcast_state()
            return web.json_response({"workspace": ws})
        if action == "ratio":
            split = find_split(ws.get("layout"), data.get("split_id"))
            if split:
                split["ratio"] = max(0.1, min(0.9, float(data.get("ratio", 0.5))))
                save_state()
                await broadcast_state()
            return web.json_response({"ok": True})
        if action == "active_tab":
            lf = find_leaf(ws.get("layout"), data.get("pane_id"))
            if lf and data.get("terminal_id") in lf["tabs"]:
                lf["active"] = lf["tabs"].index(data["terminal_id"])
                save_state()
                await broadcast_state()
            return web.json_response({"ok": True})
        if action == "activate":
            global ACTIVE_WORKSPACE
            ACTIVE_WORKSPACE = wid
            save_state()
            await broadcast_event({"type": "active_workspace", "id": wid})
            return web.json_response({"ok": True})
        if action == "clear_notifications":
            NOTIFICATIONS.clear()
            save_state()
            await broadcast_event({"type": "notifications", "notifications": []})
            return web.json_response({"ok": True})
    except Exception as e:
        log.exception("workspace action failed")
        return web.json_response({"error": str(e)}, status=400)
    return web.json_response({"error": "未知操作"}, status=400)


async def api_workspace_delete(request):
    wid = request.match_info["wid"]
    close_workspace(wid)
    global ACTIVE_WORKSPACE
    if ACTIVE_WORKSPACE == wid:
        ACTIVE_WORKSPACE = WORKSPACES[0]["id"] if WORKSPACES else None
    save_state()
    await broadcast_state()
    return web.json_response({"ok": True})


async def api_workspace_pane_delete(request):
    wid = request.match_info["wid"]
    pid = request.match_info["pid"]
    ws = workspace_by_id(wid)
    if ws:
        lf = find_leaf(ws.get("layout"), pid)
        if lf:
            for tid in list(lf["tabs"]):
                t = TERMINALS.pop(tid, None)
                if t:
                    t.close()
            ws["layout"] = remove_leaf(ws.get("layout"), pid)
            save_state()
            await broadcast_state()
    return web.json_response({"ok": True})


async def api_workspace_tab_delete(request):
    wid = request.match_info["wid"]
    pid = request.match_info["pane_id"]
    tid = request.match_info["tid"]
    ws = workspace_by_id(wid)
    if ws:
        lf = find_leaf(ws.get("layout"), pid)
        if lf and tid in lf["tabs"]:
            lf["tabs"].remove(tid)
            t = TERMINALS.pop(tid, None)
            if t:
                t.close()
            if not lf["tabs"]:
                ws["layout"] = remove_leaf(ws.get("layout"), pid)
            elif lf["active"] >= len(lf["tabs"]):
                lf["active"] = len(lf["tabs"]) - 1
            save_state()
            await broadcast_state()
    return web.json_response({"ok": True})


async def api_notifications_clear(request):
    NOTIFICATIONS.clear()
    save_state()
    await broadcast_event({"type": "notifications", "notifications": []})
    return web.json_response({"ok": True})


async def api_terminal_action(request):
    tid = request.match_info["tid"]
    action = request.match_info["action"]
    t = TERMINALS.get(tid)
    if not t:
        return web.json_response({"error": "终端不存在"}, status=404)
    if action == "input":
        if not t.alive:
            return web.json_response({"error": "终端未运行"}, status=409)
        data = await request.json()
        t.write(data.get("data", ""))
        return web.json_response({"ok": True})
    if action == "output":
        tail = int(request.query.get("tail", "65536"))
        text = bytes(t.buffer[-tail:]).decode("utf-8", errors="ignore")
        if request.query.get("strip") == "1":
            text = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", text)
        return web.json_response({"text": text, "state": t.state})
    if action in ("start", "restart"):
        if request.method != "POST":
            raise web.HTTPMethodNotAllowed(request.method, ["POST"])
        if t.kind == "task":
            return web.json_response({"error": "请从任务面板确认启动"}, status=409)
        waiting = not t.alive and t.state in ("paused", "failed")
        if waiting != (action == "start"):
            return web.json_response({"error": "终端状态已改变，请刷新后重试"}, status=409)
        if not waiting:
            t.close()
        try:
            t.start(asyncio.get_running_loop())
        except Exception as e:
            t.state = "failed"
            t.state_detail = str(e)
            await broadcast_state()
            return web.json_response({"error": str(e)}, status=500)
        await broadcast_state()
        return web.json_response({"terminal": t.meta()})
    return web.json_response({"error": "未知操作"}, status=400)


async def ws_state(request):
    ws = web.WebSocketResponse(heartbeat=25)
    await ws.prepare(request)
    STATE_WS.add(ws)
    try:
        await ws.send_str(json.dumps({"type": "state", "state": build_snapshot()}, ensure_ascii=False))
        async for msg in ws:
            pass
    finally:
        STATE_WS.discard(ws)
    return ws


async def ws_terminal(request):
    tid = request.match_info["tid"]
    t = TERMINALS.get(tid)
    if not t:
        return web.Response(status=404, text="no terminal")
    ws = web.WebSocketResponse(heartbeat=25, max_msg_size=1024 * 1024)
    await ws.prepare(request)
    async with t.lock:
        await ws.send_str(json.dumps({"type": "init", "terminal": t.meta()}, ensure_ascii=False))
        if t.buffer:
            await ws.send_bytes(bytes(t.buffer))
        t.subscribers.add(ws)
    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                except Exception:
                    continue
                tt = data.get("type")
                if tt == "input":
                    t.write(data.get("data", ""))
                elif tt == "resize":
                    t.resize(data.get("cols", 130), data.get("rows", 35))
            elif msg.type == WSMsgType.BINARY:
                try:
                    t.write(msg.data.decode("utf-8", errors="ignore"))
                except Exception:
                    pass
    finally:
        t.subscribers.discard(ws)
    return ws


async def api_shutdown(request):
    save_state()

    async def later():
        await asyncio.sleep(0.25)
        await request.app.shutdown()
        for t in list(TERMINALS.values()):
            t.close()
        os._exit(0)

    asyncio.create_task(later())
    return web.json_response({"ok": True})


class ProxyServer:
    def __init__(self):
        self.token = ""
        self.reload_token()
        self.runner = None

    def reload_token(self):
        try:
            self.token = TOKEN_FILE.read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            self.token = ""

    async def start(self):
        global PROXY_BIND_ERROR
        PROXY_BIND_ERROR = None
        if not self.token:
            log.warning("ws token missing: %s", TOKEN_FILE)
        app = web.Application()
        app.router.add_get("/", self.handle)
        self.runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
        await self.runner.setup()
        try:
            await web.TCPSite(self.runner, "127.0.0.1", PROXY_PORT).start()
        except OSError as exc:
            await self.close()
            PROXY_BIND_ERROR = f"Codex 代理端口 {PROXY_PORT} 不可用，请更换端口并重启服务"
            log.warning("proxy port %s unavailable: %s", PROXY_PORT, exc)

    async def close(self):
        if self.runner:
            await self.runner.cleanup()
            self.runner = None

    async def handle(self, request):
        client = web.WebSocketResponse(max_msg_size=0)
        if not client.can_prepare(request).ok:
            raise web.HTTPBadRequest(text="WebSocket required")
        # The CLI only accepts host:port. Its local bearer value identifies
        # the launching PTY and is never sent to the remote app-server.
        auth = request.headers.get("Authorization", "")
        term = next((t for t in TERMINALS.values() if t.route and auth == "Bearer " + t.route), None)

        def remember(thread_id, empty):
            if not term.route or auth != "Bearer " + term.route or TERMINALS.get(term.id) is not term:
                return
            if term.spec.get("thread_id") != thread_id or term.spec.get("thread_empty") != empty:
                term.spec.update(thread_id=thread_id, thread_empty=empty)
                save_state()

        if request.headers.get("Origin") or (auth and not term):
            raise web.HTTPUnauthorized(text="Unknown terminal")
        profile = get_profile(term.spec["profile_id"] if term else "default")
        if term and term.spec["binding"] != profile.binding("codex"):
            raise web.HTTPConflict(text="Server changed")
        try:
            token = self.token if profile.id == "default" else profile.token()
        except ValueError as e:
            raise web.HTTPServiceUnavailable(text="Token file unavailable") from e
        if term:
            # A failed handshake during a reconnect also consumes the retry budget.
            term.upstream_lost = term.retries > 0
        headers = {"Host": profile.remote_ingress_host, "Authorization": "Bearer " + token}
        scheme = "wss" if profile.tls else "ws"
        url = f"{scheme}://{profile.authority}:{profile.remote_port}/"
        async with ClientSession(timeout=ClientTimeout(total=None, sock_connect=10)) as session:
            try:
                async with asyncio.timeout(15):
                    upstream = await session.ws_connect(url, headers=headers, max_msg_size=0)
            except WSServerHandshakeError as exc:
                status = exc.status if 400 <= exc.status <= 599 else 502
                return web.Response(status=status, text="Codex handshake failed")
            except (ClientError, OSError, asyncio.TimeoutError) as exc:
                log.warning("proxy upstream connection failed: %s", type(exc).__name__)
                raise web.HTTPBadGateway(text="Codex connection failed") from exc
            async with upstream:
                await client.prepare(request)
                if term:
                    term.upstream_lost = False
                lost = await relay(client, upstream, remember if term else None)
                if term and term.route and auth == "Bearer " + term.route:
                    term.upstream_lost = lost
        return client


async def mark_ready():
    await asyncio.sleep(0.3)
    try:
        READY_FILE.write_text(str(os.getpid()), encoding="utf-8")
    except Exception:
        pass


async def checkpoint(app):
    # A suspend/resume or VPN change must never replay a command or restart a live shell.
    async def maintain():
        previous = time.monotonic()
        ticks = 0
        while True:
            await asyncio.sleep(3)
            now = time.monotonic()
            ticks += 1
            if now - previous > 10:
                await broadcast_event({"type": "wake"})
                for term in tuple(TERMINALS.values()):
                    if term.state == "failed" and term.retries and term.profile and not term.alive:
                        try:
                            term.start(asyncio.get_running_loop())
                        except Exception as exc:
                            term.state_detail = str(exc)
                        await broadcast_terminal(term, notify=False)
            previous = now
            if ticks % 5 == 0 and CFG.get("restore_history") and any(
                    t.history_dirty for t in TERMINALS.values()):
                save_state()

    job = asyncio.create_task(maintain())
    try:
        yield
    finally:
        job.cancel()
        await asyncio.gather(job, return_exceptions=True)


async def on_startup(app):
    app[PROXY_KEY] = ProxyServer()
    await app[PROXY_KEY].start()
    load_state(asyncio.get_running_loop())
    asyncio.create_task(mark_ready())


async def on_cleanup(app):
    try:
        READY_FILE.unlink()
    except Exception:
        pass
    save_state()
    for t in list(TERMINALS.values()):
        t.close()
    for item in PORT_FORWARDS.values():
        item["server"].close()
    PORT_FORWARDS.clear()
    await app[PROXY_KEY].close()


@web.middleware
async def local_origin(request, handler):
    # A remote page in a preview frame must not issue desktop commands.
    if not re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?", request.host, re.I):
        raise web.HTTPForbidden(text="Loopback host required")
    origin = request.headers.get("Origin")
    if origin and origin != f"{request.scheme}://{request.host}":
        raise web.HTTPForbidden(text="Local origin required")
    return await handler(request)


def main():
    app = web.Application(client_max_size=256 * 1024 * 1024, middlewares=[local_origin])
    sessions = browser_automation.register(app)
    workbench.register(app, _SERVER)
    workspace_files.register(app, _SERVER)
    workspace_tasks.register(app, _SERVER, sessions)
    app.cleanup_ctx.append(checkpoint)
    app.router.add_get("/", index)
    app.router.add_get("/favicon.ico", favicon)
    app.router.add_get("/api/status", api_status)
    app.router.add_get("/api/ready", api_ready)
    app.router.add_post("/api/upload", api_upload)
    app.router.add_post("/api/notify", api_notify)
    app.router.add_post("/api/port-forward", api_port_forward)
    app.router.add_get("/api/config", api_config)
    app.router.add_post("/api/profiles/select", api_select_profile)
    app.router.add_post("/api/config", api_config)
    app.router.add_post("/api/restart", api_restart)
    app.router.add_get("/api/state", api_state)
    app.router.add_post("/api/workspaces", api_workspaces)
    app.router.add_get("/api/templates", api_templates)
    app.router.add_post("/api/templates/from-workspace", api_template_from_workspace)
    app.router.add_delete("/api/templates/{tid}", api_template_delete)
    app.router.add_post("/api/workspaces/from-template", api_workspace_from_template)
    app.router.add_post("/api/workspaces/{wid}/{action}", api_workspace_action)
    app.router.add_delete("/api/workspaces/{wid}", api_workspace_delete)
    app.router.add_delete("/api/workspaces/{wid}/panes/{pid}", api_workspace_pane_delete)
    app.router.add_delete("/api/workspaces/{wid}/tabs/{pane_id}/{tid}", api_workspace_tab_delete)
    app.router.add_post("/api/notifications/clear", api_notifications_clear)
    app.router.add_get("/api/terminals/{tid}/{action}", api_terminal_action)
    app.router.add_post("/api/terminals/{tid}/{action}", api_terminal_action)
    app.router.add_get("/ws/state", ws_state)
    app.router.add_get("/ws/terminal/{tid}", ws_terminal)
    app.router.add_get("/ws/{tid}", ws_terminal)
    app.router.add_post("/api/shutdown", api_shutdown)
    app.router.add_static("/static", STATIC_DIR, show_index=False)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    try:
        web.run_app(app, host="127.0.0.1", port=PORT, print=None)
    except OSError as e:
        log.warning("server port %s unavailable: %s", PORT, e)
        raise SystemExit(2)


if __name__ == "__main__":
    main()
