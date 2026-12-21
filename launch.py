import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from app_paths import APP_DIR, DATA_DIR, VERSION


def load_port():
    port = 18791
    path = DATA_DIR / "config.json"
    if path.exists():
        try:
            port = int(json.loads(path.read_text(encoding="utf-8")).get("port", port))
        except Exception:
            pass
    if os.environ.get("CMUX_WIN_PORT"):
        port = int(os.environ["CMUX_WIN_PORT"])
    return port


PORT = load_port()
BASE = f"http://127.0.0.1:{PORT}"
READY_FILE = DATA_DIR / "server.ready"
EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def server_alive():
    try:
        with urllib.request.urlopen(BASE + "/api/status", timeout=1.5) as r:
            return r.status == 200
    except Exception:
        return False


def open_edge():
    for edge in EDGE_CANDIDATES:
        if os.path.exists(edge):
            subprocess.Popen(
                [edge, f"--app={BASE}/?v={VERSION}", "--new-window", "--window-size=1440,920"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return
    import webbrowser
    webbrowser.open(BASE)


def open_window():
    if os.environ.get("CMUX_WIN_NO_OPEN"):
        return
    mode = os.environ.get("CMUX_WIN_WINDOW", "webview").lower()
    if mode != "edge":
        try:
            sys.path.insert(0, str(APP_DIR))
            import desktop
            desktop.run(f"{BASE}/?v={VERSION}")
            return
        except Exception as e:
            try:
                (DATA_DIR / "launcher.log").write_text(f"webview failed: {e!r}", encoding="utf-8")
            except Exception:
                pass
    open_edge()


def start_server():
    pythonw = Path(sys.executable).with_name("pythonw.exe")
    exe = str(pythonw) if pythonw.exists() else sys.executable
    flags = 0
    if os.name == "nt":
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
    subprocess.Popen(
        [exe, "-B", str(APP_DIR / "server.py")],
        cwd=str(APP_DIR),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
        creationflags=flags,
        close_fds=True,
    )


def stop_server():
    try:
        req = urllib.request.Request(BASE + "/api/shutdown", data=b"{}", method="POST")
        req.add_header("Content-Type", "application/json")
        urllib.request.urlopen(req, timeout=2).read()
        print("cmux-win stopped")
    except Exception:
        print("cmux-win is not running")


def main():
    if sys.argv[1:2] == ["--version"]:
        print(VERSION)
        return
    if sys.argv[1:2] == ["update"]:
        import updates
        sys.exit(updates.command(sys.argv[2:]))
    if len(sys.argv) > 1 and sys.argv[1] in ("stop", "--stop"):
        stop_server()
        return
    if len(sys.argv) > 1 and sys.argv[1] == "cli":
        sys.path.insert(0, str(APP_DIR))
        import cli
        sys.argv = [str(APP_DIR / "cli.py")] + sys.argv[2:]
        cli.main()
        return
    if not server_alive():
        try:
            READY_FILE.unlink()
        except Exception:
            pass
        start_server()
        deadline = time.time() + 15
        while time.time() < deadline and not READY_FILE.exists():
            time.sleep(0.15)
        if not READY_FILE.exists():
            log_file = DATA_DIR / "server.log"
            print("cmux-win server failed to start; see", log_file, file=sys.stderr)
            try:
                print(log_file.read_text(encoding="utf-8", errors="replace")[-2000:])
            except Exception:
                pass
            sys.exit(1)
        time.sleep(0.15)
    import updates
    updates.start_background()
    open_window()


if __name__ == "__main__":
    main()
