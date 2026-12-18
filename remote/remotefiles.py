#!/usr/bin/env python3
import json
import os
import shutil
import socket
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

TOKEN_FILE = Path(os.environ.get("CMUX_FILES_TOKEN_FILE", os.path.expanduser("~/.codex/ws-token")))
ALLOWED_ROOTS = [
    Path(p).resolve()
    for p in os.environ.get("CMUX_FILES_ROOTS", "/home,/tmp,/apps,/workspace").split(",")
    if p.strip()
]
HOST = os.environ.get("CMUX_FILES_HOST", "0.0.0.0")
PORT = int(os.environ.get("CMUX_FILES_PORT", "18793"))


def load_token():
    try:
        return TOKEN_FILE.read_text(encoding="utf-8").strip()
    except Exception:
        return ""


def allowed(path_str):
    try:
        p = Path(path_str).resolve()
    except Exception:
        return None
    for root in ALLOWED_ROOTS:
        try:
            p.relative_to(root)
            return p
        except ValueError:
            continue
    return None


def unique_path(target: Path):
    if not target.exists():
        return target
    stem, suffix = target.stem, target.suffix
    parent = target.parent
    i = 1
    while True:
        cand = parent / f"{stem}-{i}{suffix}"
        if not cand.exists():
            return cand
        i += 1


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _auth(self):
        token = load_token()
        if not token:
            self._json(503, {"error": "token missing"})
            return False
        auth = self.headers.get("Authorization", "")
        if auth != f"Bearer {token}":
            self._json(401, {"error": "unauthorized"})
            return False
        return True

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _tunnel(self, port):
        try:
            port = int(port)
        except Exception:
            self._json(400, {"error": "bad port"})
            return
        if not (1 <= port <= 65535):
            self._json(400, {"error": "bad port"})
            return
        try:
            up = socket.create_connection(("127.0.0.1", port), timeout=10)
        except Exception as e:
            self._json(502, {"error": str(e)})
            return
        up.settimeout(None)
        try:
            self.connection.sendall(
                b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tunnel\r\n\r\n"
            )
        except Exception:
            up.close()
            return
        self.close_connection = True
        conn = self.connection

        def pipe(a, b):
            try:
                while True:
                    d = a.recv(65536)
                    if not d:
                        break
                    b.sendall(d)
            except Exception:
                pass
            finally:
                try:
                    b.shutdown(socket.SHUT_WR)
                except Exception:
                    pass

        t = threading.Thread(target=pipe, args=(up, conn), daemon=True)
        t.start()
        pipe(conn, up)
        t.join(2)
        try:
            up.close()
        except Exception:
            pass
        try:
            conn.close()
        except Exception:
            pass

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path == "/tunnel":
            if not self._auth():
                return
            qs = urllib.parse.parse_qs(url.query)
            self._tunnel((qs.get("port") or ["0"])[0])
            return
        if url.path == "/health":
            if not self._auth():
                return
            self._json(200, {"ok": True, "roots": [str(r) for r in ALLOWED_ROOTS]})
            return
        if url.path == "/download":
            if not self._auth():
                return
            qs = urllib.parse.parse_qs(url.query)
            raw = (qs.get("path") or [""])[0]
            p = allowed(raw)
            if not p or not p.is_file():
                self._json(404, {"error": "file not found"})
                return
            try:
                size = p.stat().st_size
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(size))
                self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + urllib.parse.quote(p.name))
                self.end_headers()
                with p.open("rb") as f:
                    shutil.copyfileobj(f, self.wfile, 1024 * 128)
            except Exception as e:
                self._json(500, {"error": str(e)})
            return
        self._json(404, {"error": "not found"})

    def do_PUT(self):
        if not self._auth():
            return
        url = urllib.parse.urlparse(self.path)
        if url.path != "/upload":
            self._json(404, {"error": "not found"})
            return
        qs = urllib.parse.parse_qs(url.query)
        raw = (qs.get("path") or [""])[0]
        if not raw:
            self._json(400, {"error": "path required"})
            return
        target = allowed(raw)
        if not target:
            self._json(403, {"error": "path not allowed"})
            return
        if target.is_dir():
            self._json(400, {"error": "target is a directory"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except Exception:
            length = 0
        if length <= 0:
            self._json(400, {"error": "empty body"})
            return
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target = unique_path(target)
            tmp = target.with_name(target.name + ".part")
            remaining = length
            with tmp.open("wb") as f:
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        break
                    f.write(chunk)
                    remaining -= len(chunk)
            if remaining != 0:
                tmp.unlink(missing_ok=True)
                self._json(400, {"error": "incomplete body"})
                return
            os.replace(tmp, target)
            self._json(200, {"path": str(target), "size": target.stat().st_size})
        except PermissionError:
            self._json(403, {"error": "permission denied"})
        except Exception as e:
            self._json(500, {"error": str(e)})


def main():
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    sys.stderr.write(f"cmux-win remote files listening on {HOST}:{PORT}\n")
    srv.serve_forever()


if __name__ == "__main__":
    main()
