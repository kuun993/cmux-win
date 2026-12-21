import json
import unittest

from codex_session import ThreadTracker


MAIN = "019c6e27-e55b-73d1-87d8-4e01f1f75043"
OTHER = "019c7714-3b77-74d1-9866-e1f484aae2ab"


class ThreadTrackerTests(unittest.TestCase):
    def setUp(self):
        self.selected = []
        self.tracker = ThreadTracker(lambda *args: self.selected.append(args))

    def send(self, method, **params):
        self.tracker.observe(json.dumps({"method": method, "id": 0, "params": params}), True)

    def receive(self, **payload):
        self.tracker.observe(json.dumps(payload), False)

    def test_only_the_selected_threads_first_turn_marks_it_resumable(self):
        self.send("thread/start", threadSource="user", ephemeral=False)
        self.receive(id=0, result={"thread": {"id": MAIN, "turns": [], "ephemeral": False}})
        self.receive(method="turn/started", params={"threadId": OTHER})
        self.assertEqual(self.selected, [(MAIN, True)])
        self.receive(method="turn/started", params={"threadId": MAIN})
        self.receive(method="turn/started", params={"threadId": MAIN})
        self.assertEqual(self.selected, [(MAIN, True), (MAIN, False)])

    def test_ephemeral_or_background_threads_never_replace_the_saved_id(self):
        self.send("thread/start", threadSource="thread_title", ephemeral=True)
        self.receive(id=0, result={"thread": {"id": OTHER}})
        self.send("thread/start")
        self.receive(id=0, result={"thread": {"id": OTHER, "ephemeral": True}})
        self.send("thread/fork", threadSource="user")
        self.receive(id=0, result={"thread": {"id": MAIN, "turns": [{}]}})
        self.assertEqual(self.selected, [(MAIN, False)])

    def test_read_notifications_and_errors_cannot_select_a_session(self):
        self.send("thread/read", threadId=MAIN)
        self.receive(id=0, result={"thread": {"id": MAIN}})
        self.send("thread/resume", threadId=MAIN)
        self.receive(method="thread/started", params={"thread": {"id": OTHER}})
        self.receive(id=0, error={"message": "unavailable", "code": -32600})
        self.receive(id=0, result={"thread": {"id": MAIN}})
        self.assertEqual(self.selected, [])
