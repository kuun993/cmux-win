"""Keep mutable files outside side-by-side Windows installations."""
import json
import os
from pathlib import Path


def data_directory(app_dir, installed):
    if not installed:
        return app_dir
    data = Path(os.environ["LOCALAPPDATA"]) / "cmux-win"
    data.mkdir(parents=True, exist_ok=True)
    return data


APP_DIR = Path(__file__).resolve().parent
_metadata = APP_DIR / "installed.json"
INSTALLED = _metadata.is_file()
_build = json.loads(_metadata.read_text(encoding="utf-8")) if INSTALLED else {}
VERSION = _build.get("version", "0.9.0")
PUBLIC_KEY = _build.get("public_key")
DATA_DIR = data_directory(APP_DIR, INSTALLED)
