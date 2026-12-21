"""The same transport is used for Rust ConPTY and the pywinpty fallback."""
import asyncio
import threading
import unittest
from unittest.mock import Mock

from terminal_io import OutputQueue, TerminalTransport, READ_AHEAD


class TransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_read_ahead_bounded_even_when_loop_is_busy(self):
        queue = OutputQueue(asyncio.get_running_loop())
        posted = threading.Event()
        completed = threading.Event()

        def fill():
            for _ in range(READ_AHEAD):
                queue.offer(b"data")
            posted.set()
            if queue.offer(b"extra"):
                completed.set()

        worker = threading.Thread(target=fill, daemon=True)
        worker.start()
        self.addCleanup(queue.closed.set)
        self.assertTrue(await asyncio.to_thread(posted.wait, 3))
        self.assertFalse(completed.is_set())
        self.assertEqual(await queue.get(), b"data")
        self.assertTrue(await asyncio.to_thread(completed.wait, 3))
        await asyncio.to_thread(worker.join, 1)
        self.assertEqual(queue.qsize(), READ_AHEAD)

    async def test_input_waiting_during_restart_never_reaches_other_pty(self):
        term = TerminalTransport()
        term.alive = True
        term.pty = old = Mock()
        async with term.io_lock:
            send = asyncio.create_task(term.send_input("old command"))
            await asyncio.sleep(0)
            term.pty = Mock()
        with self.assertRaises(OSError):
            await send
        term.pty.write.assert_not_called()
        old.write.assert_not_called()

    async def test_blocked_input_does_not_freeze_event_loop_or_reorder_commands(self):
        term = TerminalTransport()
        term.alive = True
        term.pty = Mock()
        entered = threading.Event()
        unblock = threading.Event()
        self.addCleanup(unblock.set)
        def write(text):
            if text == "1":
                entered.set()
                self.assertTrue(unblock.wait(3))
        term.pty.write.side_effect = write
        first = asyncio.create_task(term.send_input("1"))
        self.assertTrue(await asyncio.to_thread(entered.wait, 2))
        second = asyncio.create_task(term.send_input("2"))
        await asyncio.sleep(.01)
        self.assertEqual(term.pty.write.call_count, 1)
        unblock.set()
        await asyncio.gather(first, second)
        self.assertEqual([c.args[0] for c in term.pty.write.call_args_list], ["1", "2"])
        with self.assertRaises(ValueError):
            await term.resize(0, 25)
        term.pty.setwinsize.assert_not_called()
