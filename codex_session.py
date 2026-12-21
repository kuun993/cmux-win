"""Observe successful CLI session selections without storing conversation data."""

import asyncio
import json
import uuid

from aiohttp import WSMsgType

ROUTE_ENV = "CMUX_WIN_CODEX_ROUTE"


def valid_thread_id(value):
    if not isinstance(value, str) or len(value) != 36:
        return False
    try:
        return str(uuid.UUID(value)) == value.lower()
    except ValueError:
        return False


class ThreadTracker:
    def __init__(self, remember):
        self.remember = remember
        self.pending = {}
        self.empty_thread = None

    def observe(self, data, from_cli):
        # Server notifications can refer to background agents. Only match
        # replies to this connection's explicit session selection requests.
        if not from_cli and not self.pending and not self.empty_thread:
            return
        try:
            msg = json.loads(data)
        except (ValueError, RecursionError):
            return
        if not isinstance(msg, dict):
            return
        method = msg.get("method")
        params = msg.get("params")
        if not isinstance(params, dict):
            params = {}
        if not from_cli and method == "turn/started":
            # The app-server assigns a UUID before it creates a rollout.
            if self.empty_thread and params.get("threadId") == self.empty_thread:
                self.remember(self.empty_thread, False)
                self.empty_thread = None
            return
        key = msg.get("id")
        if type(key) not in (int, str):
            return
        if from_cli:
            if (method in ("thread/start", "thread/resume", "thread/fork")
                    and not params.get("ephemeral")
                    and params.get("threadSource") in (None, "user")):
                self.pending[key] = method
            return
        if method or key not in self.pending:
            return
        operation = self.pending.pop(key)
        result = msg.get("result")
        if "error" in msg or not isinstance(result, dict):
            return
        thread = result.get("thread")
        if not isinstance(thread, dict) or thread.get("ephemeral") or not valid_thread_id(thread.get("id")):
            return
        empty = operation == "thread/start" and thread.get("turns") == []
        self.empty_thread = thread["id"] if empty else None
        self.remember(thread["id"], empty)


async def relay(client, upstream, remember):
    tracker = ThreadTracker(remember) if remember else None

    async def forward(source, target):
        async for msg in source:
            if msg.type == WSMsgType.TEXT:
                if tracker:
                    tracker.observe(msg.data, source is client)
                await target.send_str(msg.data)
            elif msg.type == WSMsgType.BINARY:
                await target.send_bytes(msg.data)

    tasks = [asyncio.create_task(forward(client, upstream)),
             asyncio.create_task(forward(upstream, client))]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
        # Only an upstream disconnect can trigger a resume. A CLI quit is final.
        return tasks[1] in done and tasks[0] not in done and upstream.close_code not in (1000, 1001)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
