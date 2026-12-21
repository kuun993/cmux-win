"""Remote endpoints and OpenSSH command construction, independent of the PTY."""
import ipaddress
import re
import shlex
from dataclasses import dataclass
from pathlib import Path


def _host(value):
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*", value):
        if "%" in value:
            raise ValueError("请使用 SSH 配置别名")
        try:
            ipaddress.IPv6Address(value)
        except ValueError:
            raise ValueError("服务器地址须为主机名或 IP 地址") from None
    return value


def _text(item, key, default=""):
    value = item.get(key, default)
    if not isinstance(value, str) or any(ord(c) < 32 for c in value):
        raise ValueError(f"{key} 必须是单行文本")
    return value.strip()


def _port(item, key, default):
    value = item.get(key, default)
    minimum = 0 if key == "ssh_port" else 1
    if type(value) is not int or not (minimum <= value <= 65535):
        raise ValueError(f"{key} 端口无效")
    return value


def _flag(item, key, default):
    value = item.get(key, default)
    if not isinstance(value, bool):
        raise ValueError(f"{key} 必须是布尔值")
    return value


@dataclass(frozen=True)
class RemoteProfile:
    id: str
    name: str
    ssh_target: str = ""
    ssh_port: int = 0
    tmux: bool = False
    remote_host: str = ""
    remote_port: int = 443
    remote_ingress_host: str = ""
    token_file: str = ""
    default_remote_cwd: str = ""
    files_host: str = ""
    upload_dir: str = "/tmp/cmux-uploads"
    tls: bool = True
    integration: bool = False

    @classmethod
    def parse(cls, item):
        if not isinstance(item, dict) or set(item) - cls.__annotations__.keys():
            raise ValueError("服务器配置包含未知字段")
        key = _text(item, "id")
        name = _text(item, "name")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", key) or not name:
            raise ValueError("请填写服务器名称和有效的 ID")
        target = _text(item, "ssh_target")
        if target:
            user, sep, hostname = target.rpartition("@")
            if sep and not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", user):
                raise ValueError("SSH 用户名无效")
            _host(hostname)
        host = _text(item, "remote_host")
        token = _text(item, "token_file")
        ingress = _text(item, "remote_ingress_host") or host
        files = _text(item, "files_host")
        if not (host or target):
            raise ValueError("请设置 SSH 目标或 Codex 主机")
        if host and not token:
            raise ValueError("请指定该服务器的令牌文件")
        if files and not host:
            raise ValueError("文件服务需要远程主机和令牌文件")
        if host:
            _host(host)
        for field in (ingress, files):
            if field:
                # An HTTP Host may include its port.
                if field.count(":") == 1:
                    field, port = field.split(":")
                    if not port.isascii() or not port.isdigit() or not 1 <= int(port) <= 65535:
                        raise ValueError("Host 端口无效")
                _host(field)
        cwd = _text(item, "default_remote_cwd")
        upload = _text(item, "upload_dir") or "/tmp/cmux-uploads"
        if (cwd and not cwd.startswith("/")) or not upload.startswith("/"):
            raise ValueError("远端目录必须为绝对路径")
        return cls(key, name, target, _port(item, "ssh_port", 0), _flag(item, "tmux", False),
                   host, _port(item, "remote_port", 443), ingress, token, cwd,
                   files, upload, _flag(item, "tls", True), _flag(item, "integration", False))

    @property
    def authority(self):
        return f"[{self.remote_host}]" if ":" in self.remote_host else self.remote_host

    def token(self):
        try:
            value = Path(self.token_file).expanduser().read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            value = ""
        if not value or not value.isascii() or not value.isprintable():
            raise ValueError("令牌文件不可用")
        return value

    def binding(self, kind):
        if kind == "ssh" and self.ssh_target:
            return [self.ssh_target, self.ssh_port, self.tmux] + (["helper"] if self.integration else [])
        if kind == "codex" and self.remote_host:
            return [self.remote_host, self.remote_port, self.remote_ingress_host, self.tls]
        raise ValueError(f"{self.name} 未配置 {kind}")

    def ssh_base(self):
        self.binding("ssh")
        argv = ["ssh", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
                "-o", "ConnectTimeout=15"]
        if self.ssh_port:
            argv.extend(["-p", str(self.ssh_port)])
        return argv

    def ssh(self, *, cwd="", session=None, forward_port=None):
        argv = self.ssh_base()
        if forward_port is not None:
            return argv + ["-T", "-o", "BatchMode=yes", "-W", f"127.0.0.1:{forward_port}", self.ssh_target]
        argv.extend(["-tt", self.ssh_target])
        if cwd and (not cwd.startswith("/") or any(ord(c) < 32 for c in cwd)):
            raise ValueError("SSH 目录必须是绝对路径")
        if self.integration:
            return argv + [self.integrated_command(cwd, session)]
        if self.tmux:
            if not session or not re.fullmatch(r"cmux-[a-f0-9]{32}", session):
                raise ValueError("tmux 会话标识无效")
            cmd = ["exec", "tmux", "new-session", "-A", "-s", session]
            if cwd:
                cmd.extend(["-c", cwd])
            argv.append(shlex.join(cmd))
        elif cwd:
            argv.append(f'cd {shlex.quote(cwd)} && exec "$SHELL" -l')
        return argv

    def integrated_command(self, cwd, session):
        # Install only inside this user's private tool directory. The helper can
        # request a preview via terminal output, never direct a desktop action.
        steps = [
            'set -e', 'original_umask=$(umask)', 'umask 077', 'bin="$HOME/.local/share/cmux-win/bin"', 'mkdir -p "$bin"',
            'file="$bin/cmux.$$"', "trap 'rm -f \"$file\"' EXIT",
            "printf '%s\\n' " + shlex.join(HELPER.splitlines()) + ' > "$file"',
            'chmod 700 "$file"', 'mv -f "$file" "$bin/cmux"',
            'umask "$original_umask"', 'export PATH="$bin:$PATH" CMUX_WIN_REMOTE=1',
        ]
        if cwd:
            steps.append("cd " + shlex.quote(cwd))
        if self.tmux:
            if not session or not re.fullmatch(r"cmux-[a-f0-9]{32}", session):
                raise ValueError("tmux 会话标识无效")
            steps.extend(['command -v tmux >/dev/null || { echo "Install tmux or turn off session persistence"; exit 1; }',
                          'exec tmux new-session -A -s ' + session + ' -e "PATH=$PATH" -e CMUX_WIN_REMOTE=1'])
        else:
            steps.append('exec "$SHELL" -i')
        return "sh -c " + shlex.quote("; ".join(steps))


HELPER = r"""#!/bin/sh
case "$1" in
  notify)
    shift
    message=$(printf '%s' "$*" | tr -d '[:cntrl:]' | cut -c1-200)
    printf '\033]777;notify;cmux;%s\007\n' "$message"
    ;;
  browser)
    [ "$2" = open ] || exit 2
    case "$3" in
      http://localhost:*|http://127.0.0.1:*|https://localhost:*|https://127.0.0.1:*)
        printf '[cmux preview] %s\n' "$3" | tr -d '\033\007' ;;
      *) echo 'Expected http://localhost:PORT' >&2; exit 2 ;;
    esac
    ;;
  *) echo 'cmux notify MESSAGE | cmux browser open http://localhost:PORT' >&2; exit 2 ;;
esac"""


def parse_profiles(cfg, default):
    profiles = {"default": default}
    raw = cfg.get("profiles", [])
    if not isinstance(raw, list):
        raise ValueError("profiles 必须是列表")
    for item in raw:
        profile = RemoteProfile.parse(item)
        if profile.id in profiles:
            raise ValueError("服务器 ID 重复或保留")
        profiles[profile.id] = profile
    active = cfg.get("active_profile", "default")
    if not isinstance(active, str) or active not in profiles:
        raise ValueError("当前服务器不存在")
    return profiles
