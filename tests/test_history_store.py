import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from contextlib import closing
from unittest.mock import patch

import history_store
import workbench


def snapshot(body):
    return {'workspaces': [], 'terminals': {'t': {'spec': {}, 'history': body}}}


class HistoryStoreTests(unittest.TestCase):
    def setUp(self):
        self.state = Path(self.enterContext(tempfile.TemporaryDirectory())) / "state.json"
        self.db = history_store.database(self.state)

    def test_layout_only_does_not_create_a_database(self):
        workbench.save_snapshot(self.state, {"workspaces": []})
        self.assertFalse(self.db.exists())

    def test_legacy_history_then_current_and_backup_survive(self):
        old = snapshot("legacy-encrypted")
        self.state.write_text(json.dumps(old))
        self.assertTrue(history_store.restore(self.state, old))
        self.assertEqual(old['terminals']['t']['history'], "legacy-encrypted")
        for value in ("a", "b", "c", "d"):
            workbench.save_snapshot(self.state, snapshot(value))
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(set(db.execute("SELECT body FROM history")), {("c",), ("d",)})
        state, recovered = workbench.read_snapshot(self.state)
        self.assertFalse(recovered)
        self.assertNotIn('history', state['terminals']['t'])
        self.assertTrue(history_store.restore(self.state, state))
        self.assertEqual(state['terminals']['t']['history'], "d")
        self.state.write_text("{broken")
        state, recovered = workbench.read_snapshot(self.state)
        self.assertTrue(recovered)
        self.assertTrue(history_store.restore(self.state, state))
        self.assertEqual(state['terminals']['t']['history'], "c")
        history_store.clear(self.state)
        self.assertFalse(self.db.exists())

    def test_references_cannot_cross_tabs(self):
        workbench.save_snapshot(self.state, snapshot("a"))
        state, _ = workbench.read_snapshot(self.state)
        state['terminals']['other'] = state['terminals'].pop('t')
        self.assertFalse(history_store.restore(self.state, state))
        self.assertNotIn("history", state['terminals']['other'])

    def test_corruption_preserves_layout_and_encrypted_legacy_format(self):
        workbench.save_snapshot(self.state, snapshot("a"))
        state, _ = workbench.read_snapshot(self.state)
        self.db.write_bytes(b"invalid db")
        self.assertFalse(history_store.restore(self.state, state))
        workbench.save_snapshot(self.state, snapshot("b"))
        self.assertEqual(workbench.read_snapshot(self.state)[0], snapshot("b"))

    def test_interrupted_json_publish_does_not_discard_prior_history(self):
        workbench.save_snapshot(self.state, snapshot("a"))
        with patch.object(Path, 'replace', side_effect=OSError("busy")):
            with self.assertRaises(OSError):
                workbench.save_snapshot(self.state, snapshot("b"))
        state, _ = workbench.read_snapshot(self.state)
        self.assertTrue(history_store.restore(self.state, state))
        self.assertEqual(state['terminals']['t']['history'], "a")
