"""Content-addressed, DPAPI-encrypted scrollback. Layout JSON stays portable."""
from contextlib import closing
import hashlib
import logging
import sqlite3

log = logging.getLogger(__name__)


def database(state_file):
    return state_file.with_suffix('.history.sqlite3')


def _key(tid, ciphertext):
    return hashlib.sha256((tid + '\0' + ciphertext).encode('ascii')).hexdigest()


def stage(state_file, snapshot):
    """Commit encrypted bodies before publishing any references to them."""
    records = snapshot.get('terminals', {})
    blobs = {}
    for tid, record in records.items():
        body = record.get('history')
        if body:
            blobs[tid] = (_key(tid, body), body)
    if not blobs:
        return
    try:
        with closing(sqlite3.connect(database(state_file), timeout=.1)) as db, db:
            db.execute('CREATE TABLE IF NOT EXISTS history (key TEXT PRIMARY KEY, body TEXT NOT NULL)')
            # Switching workspaces usually changes layout only. Do not send
            # all unchanged encrypted bodies through the SQLite write path.
            existing = {key for key, in db.execute('SELECT key FROM history')}
            additions = [(key, body) for key, body in blobs.values() if key not in existing]
            if additions:
                db.executemany('INSERT OR IGNORE INTO history VALUES (?, ?)', additions)
    except sqlite3.Error:
        # Keep the compatible encrypted JSON form if SQLite is unavailable.
        log.warning('Could not write history database, keeping encrypted history inline')
        return
    for tid, (key, _) in blobs.items():
        del records[tid]['history']
        records[tid]['history_ref'] = key


def restore(state_file, snapshot):
    """A missing or corrupt optional history must not block workspace recovery."""
    refs = {tid: record['history_ref'] for tid, record in snapshot.get('terminals', {}).items()
            if isinstance(record.get('history_ref'), str)}
    if not refs:
        return True
    if not database(state_file).is_file():
        return False
    complete = True
    try:
        with closing(sqlite3.connect(database(state_file), timeout=.1)) as db:
            for tid, key in refs.items():
                row = db.execute('SELECT body FROM history WHERE key=?', (key,)).fetchone()
                if row and isinstance(row[0], str) and _key(tid, row[0]) == key:
                    snapshot['terminals'][tid]['history'] = row[0]
                else:
                    complete = False
    except (sqlite3.Error, UnicodeError):
        return False
    return complete


def prune(state_file, current, previous):
    path = database(state_file)
    if not path.is_file():
        return
    keep = {record['history_ref'] for snapshot in (current, previous) if snapshot
            for record in snapshot.get('terminals', {}).values()
            if isinstance(record.get('history_ref'), str)}
    try:
        with closing(sqlite3.connect(path, timeout=.1)) as db, db:
            unused = [(key,) for key, in db.execute('SELECT key FROM history') if key not in keep]
            if unused:
                db.execute('PRAGMA secure_delete=ON')
                db.executemany('DELETE FROM history WHERE key=?', unused)
    except sqlite3.Error:
        log.warning('Could not prune unused encrypted history')


def clear(state_file):
    path = database(state_file)
    for suffix in ('', '-journal', '-shm', '-wal'):
        path.with_name(path.name + suffix).unlink(missing_ok=True)
