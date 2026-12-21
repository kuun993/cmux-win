import http.client
import json
import os
import subprocess
import sys
import time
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


def local_json(path, data=None, timeout=3):
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=timeout)
    try:
        conn.request("GET" if data is None else "POST", path,
                     None if data is None else json.dumps(data).encode("utf-8"),
                     {"Content-Type": "application/json"})
        response = conn.getresponse()
        result = json.load(response)
        if response.status != 200:
            raise ValueError(result.get("error") or f"HTTP {response.status}")
        return result
    finally:
        conn.close()


def server_alive():
    try:
        return local_json("/api/ready", timeout=1.5).get("app") == "cmux-win"
    except Exception:
        # Older installed versions can remain active during an update.
        try:
            return local_json("/api/status", timeout=3).get("ready") is True
        except Exception:
            return False


def open_folder(folder):
    directory = Path(folder).resolve()
    if not directory.is_dir():
        raise ValueError("项目目录不存在")
    return local_json("/api/workspaces", {
        "kind": "shell", "local_cwd": str(directory), "title": directory.name or str(directory),
    }, timeout=15)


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
    mode = os.environ.get("CMUX_WIN_WINDOW", "auto").lower()
    host = APP_DIR / "cmux-desktop-host.exe"
    url = f"{BASE}/?v={VERSION}"
    if mode in ("auto", "tauri") and (host.is_file() or mode == "tauri"):
        try:
            # The service owns the PTYs. Closing either shell only exits the UI.
            subprocess.run([str(host), url], cwd=APP_DIR, check=True)
            return
        except (OSError, subprocess.CalledProcessError) as exc:
            if mode == "tauri":
                raise
            try:
                (DATA_DIR / "launcher.log").write_text(f"Tauri startup failed: {exc!r}", encoding="utf-8")
            except OSError:
                pass
    if mode != "edge":
        try:
            sys.path.insert(0, str(APP_DIR))
            import desktop
            desktop.run(url)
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
        local_json("/api/shutdown", {})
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
    if sys.argv[1:2] == ["--folder"]:
        try:
            if len(sys.argv) != 3:
                raise ValueError("请指定项目目录")
            open_folder(sys.argv[2])
        except Exception as exc:
            if sys.stderr:
                print(str(exc), file=sys.stderr)
            elif os.name == "nt":
                import ctypes
                ctypes.windll.user32.MessageBoxW(None, str(exc), "cmux-win", 0x30)
            raise SystemExit(1)
    import updates
    updates.start_background()
    open_window()


if __name__ == "__main__":
    main()
