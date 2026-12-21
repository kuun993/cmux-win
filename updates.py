"""Opt-in, signed Windows updates. Run outside the UI and server processes."""
import hashlib
import json
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from app_paths import APP_DIR, DATA_DIR, INSTALLED, PUBLIC_KEY, VERSION

REPO = "kuun993/cmux-win"
LATEST = f"https://api.github.com/repos/{REPO}/releases/latest"
CURRENT = APP_DIR.parent / "bin" / "current.txt"
ENABLED = DATA_DIR / "auto-update.enabled"
REPORT = DATA_DIR / "update.log"
MAX_BYTES = 256 * 1024 * 1024


def version_tuple(version):
    if not re.fullmatch(r"(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}", version):
        raise ValueError("Expected a stable X.Y.Z version")
    parts = tuple(map(int, version.split(".")))
    if max(parts) > 65535:
        raise ValueError("Windows version components must be <= 65535")
    return parts


def installer_name(version):
    version_tuple(version)
    return f"cmux-win-{version}-windows-x64.exe"


def read_metadata(url, limit):
    with urllib.request.urlopen(url, timeout=15) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Oversized update metadata")
    return data


def update(action):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    if action not in ("check", "install", "auto"):
        raise ValueError("Unknown update action")
    if action == "auto" and not ENABLED.is_file():
        return "Automatic updates disabled"
    release = json.loads(read_metadata(LATEST, 1024 * 1024))
    tag = release["tag_name"]
    if release["draft"] or release["prerelease"] or not tag.startswith("v"):
        return "No stable release"
    version = tag[1:]
    if version_tuple(version) <= version_tuple(VERSION):
        return f"Up to date ({VERSION})"

    # Derive every URL from the fixed repository and a strictly numeric version.
    # Sign the filename too, so an older binary cannot be relabeled as a new one.
    base = f"https://github.com/{REPO}/releases/download/{tag}/"
    name = installer_name(version)
    sums = read_metadata(base + "SHA256SUMS", 256)
    signature = read_metadata(base + "SHA256SUMS.sig", 64)
    Ed25519PublicKey.from_public_bytes(bytes.fromhex(PUBLIC_KEY)).verify(signature, sums)
    if not re.fullmatch(rb"[0-9a-f]{64}  " + re.escape(name.encode()) + rb"\n", sums):
        raise ValueError("Checksum does not identify the requested installer")
    if action == "check":
        return f"Available: {version}"

    with tempfile.TemporaryDirectory(dir=DATA_DIR) as tmp:
        path = Path(tmp) / name
        with urllib.request.urlopen(base + name, timeout=30) as response, path.open("xb") as target:
            while block := response.read(1024 * 1024):
                if target.tell() + len(block) > MAX_BYTES:
                    raise ValueError("Oversized installer")
                target.write(block)
        with path.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest().encode() != sums[:64]:
                raise ValueError("Installer checksum mismatch")
        if action == "auto" and not ENABLED.is_file():
            return "Automatic updates disabled"
        if CURRENT.read_text(encoding="ascii").strip() != VERSION:
            return "Installed version changed during check"
        subprocess.run([str(path), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/SP-", "/NORESTART",
                        "/NOCLOSEAPPLICATIONS", "/NORESTARTAPPLICATIONS"], check=True)
        if CURRENT.read_text(encoding="ascii").strip() != version:
            raise RuntimeError("Installer did not activate the expected version")
    return f"Installed {version}. Existing sessions continue until you stop the service."


def rollback():
    """Select the previous installed release, leaving live sessions untouched."""
    if CURRENT.read_text(encoding="ascii").strip() != VERSION:
        raise ValueError("Installed version changed")
    previous = CURRENT.with_name("previous.txt")
    if not previous.is_file():
        raise ValueError("No previous installation")
    version = previous.read_text(encoding="ascii").strip()
    if version_tuple(version) >= version_tuple(VERSION):
        raise ValueError("No older release is available")
    folder = CURRENT.parent.parent / version
    if not all((folder / name).is_file() for name in ("python.exe", "server.py", "launch.py", "installed.json")):
        raise ValueError("Previous release is incomplete")
    metadata = json.loads((folder / "installed.json").read_text(encoding="ascii"))
    if metadata.get("version") != version or not PUBLIC_KEY or metadata.get("public_key") != PUBLIC_KEY:
        raise ValueError("Previous release belongs to a different update channel")
    ENABLED.unlink(missing_ok=True)
    pointer = CURRENT.with_suffix(".tmp")
    pointer.write_text(version, encoding="ascii")
    pointer.replace(CURRENT)
    return f"Selected {version}. Automatic updates are off. Stop and reopen cmux-win to switch."


def run_locked(action):
    import msvcrt

    # The OS releases the lock even if a check is interrupted.
    with (DATA_DIR / "update.lock").open("a+b") as lock:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        if action == "auto":
            if not ENABLED.is_file() or (REPORT.exists() and time.time() - REPORT.stat().st_mtime < 86400):
                return
        try:
            result = rollback() if action == "rollback" else update(action)
        except Exception as exc:
            REPORT.write_text(f"Update failed: {type(exc).__name__}", encoding="utf-8")
            raise
        REPORT.write_text(result, encoding="utf-8")
        return result


def command(args):
    if len(args) != 1 or args[0] not in ("enable", "disable", "status", "check", "install", "rollback"):
        print("cmux-win update [enable|disable|status|check|install|rollback]")
        return 2
    if not INSTALLED:
        print("Updates require the Windows installer.", file=sys.stderr)
        return 1
    action = args[0]
    try:
        if action == "enable":
            ENABLED.touch()
        elif action == "disable":
            ENABLED.unlink(missing_ok=True)
        elif action in ("check", "install", "rollback"):
            print(run_locked(action))
            return 0
        print(f"cmux-win {VERSION}, automatic updates: {'on' if ENABLED.is_file() else 'off'}")
        if REPORT.exists():
            print(REPORT.read_text(encoding="utf-8"))
        return 0
    except Exception as exc:
        print(f"Update failed: {type(exc).__name__}", file=sys.stderr)
        return 1


def start_background():
    if not INSTALLED or not ENABLED.is_file():
        return
    try:
        subprocess.Popen([str(Path(sys.executable).with_name("pythonw.exe")), "-B", str(APP_DIR / "updates.py")],
                         cwd=APP_DIR, creationflags=subprocess.CREATE_NO_WINDOW,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        pass  # An unavailable updater must never block application startup.


if __name__ == "__main__" and INSTALLED:
    run_locked("auto")
