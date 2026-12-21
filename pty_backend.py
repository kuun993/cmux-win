"""Synchronous server PTY adapter. One long-lived helper owns each native PTY."""
import json
import os
from pathlib import Path
import signal
import struct
import subprocess
import threading

_HELPER = Path(__file__).resolve().with_name("cmux-pty.exe" if os.name == "nt" else "cmux-pty")


def _dimensions(rows, cols):
    if not (1 <= rows <= 32767 and 1 <= cols <= 32767):
        raise ValueError("终端尺寸超出范围")
    return rows, cols


def backend_name():
    requested = os.environ.get("CMUX_WIN_PTY", "").strip().lower()
    return requested or ("rust" if _HELPER.is_file() else "winpty")


class PtyProcess:
    @classmethod
    def spawn(cls, argv, *, cwd=None, env=None, dimensions=(24, 80)):
        backend = backend_name()
        if backend not in ("rust", "winpty"):
            raise ValueError("CMUX_WIN_PTY 仅支持 rust 或 winpty")
        if backend == "winpty":
            from winpty import PtyProcess as WinPty
            return WinPty.spawn(argv, cwd=cwd, env=env, dimensions=dimensions)
        return cls(argv, cwd, env, dimensions)

    def __init__(self, argv, cwd, env, dimensions):
        rows, cols = _dimensions(*dimensions)
        argv = [os.fspath(arg) for arg in argv]
        if not argv or not argv[0] or any("\0" in arg for arg in argv):
            raise ValueError("无效的终端命令")
        launch = json.dumps(
            [argv, os.path.abspath(cwd or os.getcwd()), rows, cols, os.getpid()],
            ensure_ascii=False,
        ).encode("utf-8")
        if len(launch) > 1024 * 1024:
            raise ValueError("终端启动参数过长")

        self._write_lock = threading.Lock()
        self._proc = subprocess.Popen(
            [_HELPER], cwd=_HELPER.parent, env=env, bufsize=0,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        # Wait for the real shell to start, not just for the helper to spawn.
        deadline = threading.Timer(15, self._proc.kill)
        deadline.daemon = True
        try:
            deadline.start()
            self._send(struct.pack("!I", len(launch)) + launch)
            reply = bytearray()
            while len(reply) < 4:
                chunk = self._proc.stdout.read(4 - len(reply))
                if not chunk:
                    raise OSError("无法启动终端，请检查命令、工作目录和 ConPTY 支持")
                reply.extend(chunk)
            self.pid = int.from_bytes(reply, "big")
        except BaseException:
            self._proc.kill()
            self._close()
            raise
        finally:
            deadline.cancel()

    def _send(self, frame):
        # Callers may use different worker threads. Preserve complete frames
        # and apply pipe backpressure without an intermediate input queue.
        with self._write_lock:
            remaining = memoryview(frame)
            while remaining:
                sent = self._proc.stdin.write(remaining)
                if not sent:
                    raise BrokenPipeError("终端输入管道已关闭")
                remaining = remaining[sent:]

    def write(self, data):
        raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
        if raw:
            self._send(struct.pack("!I", len(raw)) + raw)
        return len(data)

    def setwinsize(self, rows, cols):
        self._send(struct.pack("!IHH", 0, *_dimensions(rows, cols)))

    def read(self, size=4096):
        if self._proc.stdout.closed:
            return b""
        chunk = self._proc.stdout.read(size)
        if not chunk and size:
            # The reader signals EOF to Terminal only once exitstatus is set.
            self._close()
        return chunk

    @property
    def exitstatus(self):
        return self._proc.poll()

    def _close(self):
        self._proc.wait()
        self._proc.stdin.close()
        self._proc.stdout.close()

    def terminate(self, force=False):
        # Never wait on the input lock here. A stalled terminal can have both
        # stdin and stdout full. The Windows helper owns a kill-on-close job.
        if self._proc.poll() is None:
            if os.name != "nt" and self.pid > 0:
                try:
                    os.killpg(self.pid, signal.SIGKILL if force else signal.SIGHUP)
                except ProcessLookupError:
                    pass
            if os.name == "nt":
                self._proc.kill()
            else:
                try:
                    self._proc.wait(timeout=.5)
                except subprocess.TimeoutExpired:
                    self._proc.kill()
        self._close()
        return True
