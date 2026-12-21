"""Compare workspace JSON size and save latency using synthetic history bodies."""
import base64
from contextlib import nullcontext
import os
from pathlib import Path
import statistics
import tempfile
import time
from unittest.mock import patch

import workbench


def measure(bodies, inline):
    times = []
    with tempfile.TemporaryDirectory() as root:
        path = Path(root) / "state.json"
        with patch("history_store.stage") if inline else nullcontext():
            for index in range(60):
                snapshot = {"workspaces": [], "active_workspace": str(index),
                            "terminals": {tid: {"spec": {}, "history": value} for tid, value in bodies.items()}}
                started = time.perf_counter()
                workbench.save_snapshot(path, snapshot)
                if index >= 10:
                    times.append(1000 * (time.perf_counter() - started))
        print("inline" if inline else "sqlite", "json_bytes", path.stat().st_size,
              "median_ms", round(statistics.median(times), 2), "p95_ms", round(sorted(times)[47], 2))


if __name__ == "__main__":
    data = {f"tab-{i}": base64.b64encode(os.urandom(32768)).decode("ascii") for i in range(20)}
    measure(data, inline=True)
    measure(data, inline=False)
