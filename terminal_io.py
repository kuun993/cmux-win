"""Bounded PTY I/O shared by the Rust and pywinpty backends."""
import asyncio
import logging
import threading

log = logging.getLogger(__name__)
READ_SIZE = 4096
READ_AHEAD = 64


class OutputQueue(asyncio.Queue):
    """Reserve space *before* scheduling a callback on the server event loop."""

    def __init__(self, loop):
        super().__init__(maxsize=READ_AHEAD)
        self.owner = loop
        self.slots = threading.Semaphore(READ_AHEAD)
        self.closed = threading.Event()

    def offer(self, data):
        while not self.closed.is_set():
            if self.slots.acquire(timeout=.25):
                try:
                    self.owner.call_soon_threadsafe(self.put_nowait, data)
                    return True
                except RuntimeError:  # shutdown already closed the event loop
                    return False
        return False

    async def get(self):
        data = await super().get()
        self.slots.release()
        return data


class TerminalTransport:
    """One reader generation per process. Ignore late callbacks after restart."""

    def __init__(self):
        self.queue = None
        self.pty = None
        self.consumer = None
        self.io_lock = asyncio.Lock()

    def start_io(self, loop):
        self.queue = OutputQueue(loop)
        try:
            threading.Thread(target=self._reader, args=(self.pty, self.queue), daemon=True).start()
            self.consumer = loop.create_task(self._pump(self.queue))
        except Exception:
            self.close()
            raise

    def _reader(self, pty, queue):
        try:
            while not queue.closed.is_set():
                data = pty.read(READ_SIZE)
                if not data:
                    break
                if isinstance(data, str):
                    data = data.encode("utf-8", errors="replace")
                if not queue.offer(data):
                    return
        except EOFError:
            pass
        except Exception:
            if not queue.closed.is_set():
                log.warning("PTY reader stopped for %s", self.id, exc_info=True)
        finally:
            queue.offer(None)

    def write(self, data):
        if self.alive and self.pty:
            self.pty.write(data)

    async def send_input(self, data):
        if not isinstance(data, str):
            raise ValueError("终端输入必须为文本")
        await self._send("write", data)

    async def resize(self, cols, rows):
        rows, cols = int(rows), int(cols)
        if not (1 <= rows <= 32767 and 1 <= cols <= 32767):
            raise ValueError("终端尺寸无效")
        self.dimensions = (rows, cols)
        await self._send("setwinsize", rows, cols)

    async def _send(self, name, *args):
        # Do not pass self.write into a worker. It could resolve self.pty
        # after a restart and write an old command into the new session.
        pty = self.pty
        async with self.io_lock:
            if not self.alive or not pty or self.pty is not pty:
                raise OSError("终端进程已更换或退出")
            try:
                await asyncio.to_thread(getattr(pty, name), *args)
            except Exception as exc:
                raise OSError("终端输入失败") from exc

    def close_io(self):
        if self.queue:
            self.queue.closed.set()
            self.queue = None
        if self.consumer:
            self.consumer.cancel()
            self.consumer = None
        if self.pty:
            try:
                self.pty.terminate(force=True)
            except Exception:
                log.warning("Could not terminate PTY for %s", self.id)
            self.pty = None
