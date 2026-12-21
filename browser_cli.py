"""CLI transport and syntax for cmux's local, isolated browser surfaces."""

import argparse
import base64
import http.client
import json
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

LOOPBACK = {"localhost", "127.0.0.1", "0.0.0.0", "::1"}
TARGET_ACTIONS = ("click", "dblclick", "hover", "focus", "check", "uncheck")
VALUE_ACTIONS = ("fill", "type", "select")


def post(base, path, data):
    # Always connect directly to the local service. Do not follow HTTP
    # redirects or route browser input through a configured system proxy.
    connection = http.client.HTTPConnection("127.0.0.1", urlsplit(base).port, timeout=40)
    try:
        connection.request("POST", path, json.dumps(data), {
            "Content-Type": "application/json", "X-Cmux-Browser": "1",
        })
        response = connection.getresponse()
        if response.status == 404:
            raise RuntimeError("Browser API unavailable. Update and restart cmux-win.")
        result = json.load(response)
        if response.status != 200:
            raise RuntimeError(result.get("error") or f"HTTP {response.status}")
        return result
    except ConnectionRefusedError as exc:
        raise RuntimeError("Start cmux-win before using browser commands.") from exc
    finally:
        connection.close()


def checked_url(url):
    parsed = urlsplit(url)
    if (parsed.scheme not in ("http", "https") or not parsed.hostname
            or parsed.username is not None or parsed.port == 0 or "\\" in parsed.netloc):
        raise ValueError("Use an HTTP(S) URL without embedded credentials.")
    return parsed


def target_url(raw, remote, profile, base):
    raw = raw.strip()
    if raw.isdecimal():
        raw = "localhost:" + raw
    if not re.match(r"^[a-z][a-z0-9+.-]*://", raw, re.I):
        raw = "http://" + raw
    parsed = checked_url(raw)
    if not remote and profile is None:
        return raw
    if parsed.hostname not in LOOPBACK:
        raise ValueError("--remote and --profile require a localhost URL.")
    request = {"port": parsed.port or (443 if parsed.scheme == "https" else 80)}
    if profile is not None:
        if not profile.strip():
            raise ValueError("--profile requires a server ID.")
        request["profile_id"] = profile
    port = int(post(base, "/api/port-forward", request)["local_port"])
    return parsed._replace(netloc=f"127.0.0.1:{port}", path=parsed.path or "/").geturl()


def parse(args):
    if args and args[0].startswith("surface:"):
        args = ["--surface", *args]
    common = argparse.ArgumentParser(add_help=False, argument_default=argparse.SUPPRESS)
    common.add_argument("--surface", help="surface returned by open (default: last CLI page)")
    common.add_argument("--json", action="store_true", help="print JSON (default)")
    parser = argparse.ArgumentParser(prog="cmux browser", parents=[common],
                                     description="Control an isolated page visible in the cmux-win browser panel.")
    commands = parser.add_subparsers(dest="action", required=True)

    def command(name, aliases=()):
        sub = commands.add_parser(name, parents=[common], aliases=aliases)
        sub.set_defaults(action=name)
        return sub

    for name, aliases in (("open", ["new"]), ("goto", ["navigate"])):
        sub = command(name, aliases)
        sub.add_argument("url")
        sub.add_argument("--remote", action="store_true", help="forward localhost on the selected server")
        sub.add_argument("--profile", "--profile-id", help="forward localhost on this server ID (implies --remote)")
    for name in ("list", "close", "snapshot", "reload", "back", "forward"):
        command(name)
    command("url", ["get-url"])
    for name in TARGET_ACTIONS + VALUE_ACTIONS:
        sub = command(name)
        sub.add_argument("target", help="Playwright selector or @eN from snapshot")
        if name in VALUE_ACTIONS:
            sub.add_argument("value")
    command("press", ["key"]).add_argument("key")
    command("eval").add_argument("expression")
    wait = command("wait").add_mutually_exclusive_group()
    wait.add_argument("--selector", dest="target")
    wait.add_argument("--text")
    screenshot = command("screenshot")
    screenshot.add_argument("filename", nargs="?")
    screenshot.add_argument("--out", "--output", "--path", "-o", help="PNG filename on the CLI host")
    screenshot.add_argument("--full-page", action="store_true")
    options = vars(parser.parse_args(args))
    options.pop("json", None)
    filename = options.pop("filename", None)
    if filename is not None:
        if options["out"] is not None:
            parser.error("Specify only one screenshot path.")
        options["out"] = filename
    if "surface" in options and options["action"] in ("open", "list"):
        parser.error("open creates a new surface. Use goto --surface ID to navigate an existing one.")
    return options


def main(args, base):
    payload = parse(args)
    if "url" in payload:
        profile = payload.pop("profile")
        payload["url"] = target_url(payload["url"], payload.pop("remote"), profile, base)
        if profile:
            payload["profile_id"] = profile
    out = payload.pop("out", None)
    result = post(base, "/api/browser", payload)
    if payload["action"] == "screenshot":
        # The service never receives a filesystem path, and cannot choose one.
        png = base64.b64decode(result.pop("png"), validate=True)
        if out:
            path = Path(out).resolve()
            path.write_bytes(png)
        else:
            with tempfile.NamedTemporaryFile(prefix="cmux-", suffix=".png", delete=False) as file:
                file.write(png)
                path = Path(file.name)
        result["path"] = str(path)
    # Redirected Windows streams may use a legacy ANSI codepage.
    escape = sys.platform == "win32" and not sys.stdout.isatty()
    print(json.dumps(result, ensure_ascii=escape))
