"""Check independent PTY sessions on an empty, disposable cmux-win instance."""
import argparse
import json
import math
import os
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.request import Request, urlopen


def exercise(port, seconds=0, count=20):
    def api(path, data=None, method=None):
        body = None if data is None else json.dumps(data).encode()
        req = Request(f"http://127.0.0.1:{port}/api/{path}", body,
                      {"Content-Type": "application/json"}, method=method)
        with urlopen(req, timeout=30) as response:
            return json.load(response)

    if not (0 <= seconds <= 7 * 86400 and 1 <= count <= 64):
        raise ValueError("Use 1–64 workspaces and at most seven days")
    if api("state")["workspaces"]:
        raise ValueError("Use an empty disposable instance only")
    with tempfile.TemporaryDirectory(prefix="cmux-soak-") as root:
        repo = Path(root, "Source Project")
        subprocess.run(["git", "init", "--quiet", str(repo)], check=True)
        subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=test@localhost",
                        "commit", "-q", "--allow-empty", "-m", "fixture"], cwd=repo, check=True)
        return run_tasks(api, repo, count, seconds)


def run_tasks(api, repo, count, seconds):
    sessions = []
    start = time.monotonic()
    rounds = 0
    reply = "%CMUX_WIN%_%PORT%" if os.name == "nt" else "${CMUX_WIN}_$PORT"
    try:
        for offset in range(0, count, 8):
            jobs = [{"agent": "manual", "prompt": f"Fixture {i}"} for i in range(offset, min(count, offset + 8))]
            result = api("tasks", {"repo": str(repo), "prompt": "Fixture", "jobs": jobs})
            sessions.extend(result["tasks"])
            assert not result.get("warning") and all(job["alive"] for job in result["tasks"])
        for key in ("port", "workspace_id", "terminal_id", "path", "branch"):
            assert len({row[key] for row in sessions}) == count
        assert all((Path(row["path"]) / ".git").is_file() for row in sessions)
        assert sessions[0]["branch"] in api(f"tasks/{sessions[0]['id']}/diff", {})["changes"]
        while True:
            rounds += 1
            samples = []
            for i, task in enumerate(sessions):
                wid, tid = task["workspace_id"], task["terminal_id"]
                before = time.monotonic()
                assert api(f"workspaces/{wid}/activate", {})["ok"]
                samples.append(1000 * (time.monotonic() - before))
                assert api(f"terminals/{tid}/input", {"data": f"echo CMUX_R{rounds}_T{i}_{reply}\r"})["ok"]
            deadline = time.monotonic() + 30
            for i, task in enumerate(sessions):
                tid = task["terminal_id"]
                while True:
                    output = api(f"terminals/{tid}/output?strip=1")["text"]
                    if f"CMUX_R{rounds}_T{i}_1_{task['port']}" in output:
                        break
                    if time.monotonic() > deadline:
                        raise RuntimeError(f"No shell reply in workspace {i} round {rounds}")
                    time.sleep(.1)
                assert all(f"CMUX_R{rounds}_T{j}_1" not in output for j in range(count) if j != i)
            metrics = api("resources")
            assert metrics["alive"] == count
            elapsed = time.monotonic() - start
            metrics.update(seconds=round(elapsed, 1), rounds=rounds,
                           activate_p95_ms=round(sorted(samples)[math.ceil(.95 * count) - 1], 1))
            print("PTY soak", json.dumps(metrics), flush=True)
            if elapsed >= seconds:
                return metrics
            time.sleep(min(60, seconds - elapsed))
    finally:
        for task in reversed(sessions):
            api(f"tasks/{task['id']}/stop", {})
            api(f"tasks/{task['id']}/finish", {"confirm": task["branch"]})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--hours", type=float, default=0)
    parser.add_argument("--count", type=int, default=20)
    args = parser.parse_args()
    exercise(args.port, args.hours * 3600, args.count)
