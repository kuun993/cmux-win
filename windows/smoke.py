"""Install, launch and remove the artifact on a fresh Windows CI runner."""
import json
import os
import socket
import subprocess
import time
import urllib.request
import winreg
from pathlib import Path

from soak import exercise


def user_path():
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
        return winreg.QueryValueEx(key, "Path")[0].lower().split(";")


def wait_for(condition):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if condition():
            return
        time.sleep(0.2)
    raise RuntimeError("Timed out waiting for installed service")


def main():
    (installer,) = Path("dist").glob("cmux-win-*-windows-x64.exe")
    version = installer.name.split("-")[2]
    local = Path(os.environ["LOCALAPPDATA"])
    install = local / "Programs" / "cmux-win"
    data = local / "cmux-win"
    if os.environ.get("GITHUB_ACTIONS") != "true" or install.exists() or data.exists():
        raise SystemExit("Use a fresh Windows GitHub Actions runner")
    data.mkdir()
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    config = json.dumps(dict(port=port, proxy_port=0, shell_profile="cmd"))
    (data / "config.json").write_text(config)
    (data / "templates.json").write_text('{"templates":[]}')
    (data / "state.json").write_text('{"workspaces":[]}')
    options = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/SP-", "/NORESTART"]
    previous = Path("dist/previous/cmux-win-0.0.0-windows-x64.exe")
    if previous.exists():
        subprocess.run([previous.resolve(), *options], check=True, timeout=180)
        assert (install / "bin/current.txt").read_text().strip() == "0.0.0"
    setup_log = installer.with_suffix(".log").resolve()
    try:
        subprocess.run([installer.resolve(), *options, f"/LOG={setup_log}"], check=True, timeout=180)
    except subprocess.SubprocessError:
        if setup_log.exists():
            print(setup_log.read_text(encoding="utf-8", errors="replace")[-3000:])
        raise
    app = install / version
    bin_dir = install / "bin"
    assert str(bin_dir).lower() in user_path()
    for prefix, folder in (("", "%1"), ("Background\\", "%V")):
        reg = "Software\\Classes\\Directory\\" + prefix + "shell\\cmux-win\\command"
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, reg) as key:
            line = winreg.QueryValueEx(key, "")[0]
            assert line == f'"{bin_dir / "cmux-desktop.exe"}" --folder "{folder}\\."'
    assert (bin_dir / "cmux-desktop.exe").is_file()
    assert (Path(os.environ["APPDATA"]) / "Microsoft/Windows/Start Menu/Programs/cmux-win.lnk").exists()
    assert (data / "state.json").read_text() == '{"workspaces":[]}'
    assert (data / "templates.json").read_text() == '{"templates":[]}'
    assert (app / "pythonw.exe").exists()
    for item in ("cmux-desktop-host.exe", "cmux-pty.exe", "static/build/runtime.js",
                 "static/build/panels.js", "static/build/licenses.txt"):
        assert (app / item).is_file(), item
    assert (app / "packages/playwright/driver/node.exe").exists()
    assert (app / "packages/playwright/driver/package/cli.js").exists()
    assert not (app / "config.json").exists()
    assert not (app / "state.json").exists()
    os.environ["CMUX_WIN_NO_OPEN"] = "1"
    os.environ["CMUX_WIN_PTY"] = "rust"

    def call(name, *args):
        return subprocess.check_output([bin_dir / (name + ".exe"), *args], cwd=local,
                                       timeout=40, encoding="utf-8").strip()

    assert call("cmux-win", "--version") == version
    assert "automatic updates: off" in call("cmux-win", "update", "status")
    assert "automatic updates: on" in call("cmux-win", "update", "enable")
    assert "automatic updates: off" in call("cmux-win", "update", "disable")
    endpoint = f"http://127.0.0.1:{port}"
    ready = data / "server.ready"
    start = time.monotonic()
    call("cmux-win")
    cold_ms = round((time.monotonic() - start) * 1000)
    print("Cold service launch (no WebView), ms", cold_ms, flush=True)
    try:
        pid = ready.read_text()
        status = json.loads(call("cmux", "status"))
        assert status["ready"] and status["version"] == version and status["port"] == port
        assert status["pty_backend"] == "rust"
        assert Path(status["config_file"]) == data / "config.json"
        assert json.loads(call("cmux-win", "cli", "status"))["version"] == version
        assert "cmux browser" in call("cmux", "browser", "--help")
        assert "default" in call("cmux", "profiles")
        assert "checks" in json.loads(call("cmux", "doctor"))
        assert json.loads(call("cmux", "resources"))["alive"] == 0
        subprocess.run([app / "python.exe", "-B", "-X", "utf8", Path("windows/native_smoke.py").resolve(),
                        endpoint], cwd=app, check=True, timeout=60)
        subprocess.run([app / "cmux-desktop-host.exe", "--smoke", f"{endpoint}/?v={version}"],
                       cwd=app, check=True, timeout=60)
        assert ready.read_text() == pid
        assert json.loads(call("cmux", "status"))["ready"]
        print("Tauri rendered the workbench and closed without stopping the service", flush=True)
        metrics = exercise(port)
        if os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as log:
                print(f"Cold service launch (no WebView) {cold_ms} ms. "
                      f"{metrics['alive']} independent CMD sessions. "
                      f"Workspace activation API p95 {metrics['activate_p95_ms']} ms.", file=log)
        project = local / "Project & space"
        project.mkdir()
        call("cmux-win", "--folder", str(project))
        assert project.name in call("cmux", "list")
        page = json.loads(call("cmux", "browser", "open", endpoint))
        assert page["http_status"] == 200
        snapshot = json.loads(call("cmux", "browser", "snapshot", "--surface", page["surface"]))
        assert snapshot["ready_state"] == "complete" and "cmux-win" in snapshot["title"]
        assert "cmux-win" in snapshot["snapshot"]
        assert json.loads(call("cmux", "browser", "close", "--surface", page["surface"]))["closed"]
        with urllib.request.urlopen(endpoint + "/", timeout=10) as index:
            assert f"/static/app.js?v={version}".encode() in index.read()
        with urllib.request.urlopen(endpoint + "/static/vendor/xterm.js", timeout=10) as vendor:
            assert len(vendor.read()) > 10000
        with urllib.request.urlopen(endpoint + "/api/restart", data=b"{}", timeout=10) as response:
            assert json.load(response)["ok"]
        wait_for(lambda: ready.exists() and ready.read_text() not in ("", pid))
        assert json.loads(call("cmux", "status"))["version"] == version
        assert project.name in call("cmux", "list")
        assert json.loads(call("cmux", "resources"))["alive"] == 1
    finally:
        call("cmux-win", "stop")

    def stopped():
        with socket.socket() as s:
            return s.connect_ex(("127.0.0.1", port)) != 0
    wait_for(stopped)
    if previous.exists():
        before = (data / "state.json").read_bytes()
        call("cmux-win", "update", "enable")
        assert "Selected 0.0.0" in call("cmux-win", "update", "rollback")
        assert call("cmux-win", "--version") == "0.0.0"
        assert "automatic updates: off" in call("cmux-win", "update", "status")
        assert (data / "state.json").read_bytes() == before
        print("In-place upgrade and rollback passed with preserved workspaces")
    subprocess.run([install / "unins000.exe", *options], check=True, timeout=120)
    assert str(bin_dir).lower() not in user_path()
    assert (data / "config.json").read_text() == config
    assert (data / "templates.json").read_text() == '{"templates":[]}'
    assert (data / "state.json").exists()
    print(f"Windows x64 installer, service, CLI, restart and uninstall passed for {version}")


if __name__ == "__main__":
    main()
