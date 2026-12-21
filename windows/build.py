"""Build from a clean checkout with CPython 3.13 x64 on Windows."""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from updates import installer_name

ROOT = Path(__file__).resolve().parent.parent
TOOLS = ROOT / "windows"
PYTHON = "https://www.python.org/ftp/python/3.13.17/python-3.13.17-embed-amd64.zip"
PYTHON_SHA = "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38"
INNO = "https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe"
INNO_SHA = "a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c"


def download(url, digest, path):
    with urllib.request.urlopen(url, timeout=90) as src, path.open("xb") as dest:
        shutil.copyfileobj(src, dest)
    with path.open("rb") as src:
        if hashlib.file_digest(src, "sha256").hexdigest() != digest:
            raise ValueError(f"Unexpected SHA-256 for {path.name}")
    return path


NATIVE = {"desktop": "cmux-desktop-host.exe", "pty": "cmux-pty.exe"}
UI_FILES = ("runtime.js", "panels.js", "licenses.txt")


def build_components():
    # Compile locally before staging. No arbitrary binary in the checkout is shipped.
    npm = shutil.which("npm.cmd")
    if not npm:
        raise RuntimeError("Install Node.js with npm to build the TypeScript UI")
    subprocess.run([npm, "ci", "--ignore-scripts", "--no-fund", "--no-audit"], cwd=ROOT, check=True)
    subprocess.run([npm, "run", "build"], cwd=ROOT, check=True)
    for component in NATIVE:
        subprocess.run(["cargo", "build", "--release", "--locked", "--manifest-path",
                        f"native/{component}/Cargo.toml", "--target-dir", str(ROOT / "dist" / "cargo")],
                       cwd=ROOT, check=True)


def stage_components(app):
    (app / "static" / "build").mkdir(parents=True, exist_ok=True)
    for name in UI_FILES:
        shutil.copyfile(ROOT / "static" / "build" / name, app / "static" / "build" / name)
    for name in NATIVE.values():
        shutil.copyfile(ROOT / "dist" / "cargo" / "release" / name, app / name)


def stage(app, version):
    app.mkdir()
    with zipfile.ZipFile(download(PYTHON, PYTHON_SHA, app.parent / "python.zip")) as archive:
        archive.extractall(app)
    (app / "python313._pth").write_text("python313.zip\n.\npackages\n", encoding="ascii")
    subprocess.run([sys.executable, "-m", "pip", "install", "--no-compile", "--require-hashes",
                    "--no-build-isolation", "--only-binary=:all:", "--no-binary=proxy-tools",
                    "--target", str(app / "packages"), "-r", str(TOOLS / "requirements.txt")], check=True)

    # Never collect local credentials, state, user templates or untracked scripts.
    files = subprocess.check_output(["git", "ls-files", "-z", "--", ":(top,glob)*.py", "static/",
                                     "LICENSE", "config.example.json", "cmux-win.ico"], cwd=ROOT)
    for file in files.decode("utf-8").split("\0"):
        if file:
            (app / file).parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(ROOT / file, app / file)
    stage_components(app)
    index = app / "static" / "index.html"
    html = index.read_bytes().replace(b"0.9.0", version.encode())
    index.write_bytes(re.sub(rb'(/static/[^"]+\?v=)[^"]+', rb'\g<1>' + version.encode(), html))


def build(tag, public, test_upgrade=False):
    if not tag.startswith("v"):
        raise ValueError("Expected vX.Y.Z")
    version = tag[1:]
    installer_name(version)
    if not re.fullmatch("[0-9a-f]{64}", public):
        raise ValueError("CMUX_UPDATE_PUBLIC_KEY must be an Ed25519 public key in lowercase hex")
    if sys.platform != "win32" or sys.version_info[:2] != (3, 13) or sys.maxsize < 2**32:
        raise RuntimeError("Use CPython 3.13 x64 on Windows")

    out = ROOT / "dist"
    out.mkdir(exist_ok=True)
    build_components()
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        stage(work / "app", version)
        compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
        subprocess.run([str(compiler), "/nologo", "/platform:x64", f"/win32icon:{ROOT / 'cmux-win.ico'}",
                        f"/out:{work / 'launcher.exe'}", str(TOOLS / "Launcher.cs")], check=True)
        subprocess.run([str(compiler), "/nologo", "/platform:x64", "/target:winexe",
                        f"/win32icon:{ROOT / 'cmux-win.ico'}", f"/out:{work / 'desktop.exe'}",
                        str(TOOLS / "Launcher.cs")], check=True)
        inno = download(INNO, INNO_SHA, work / "inno.exe")
        subprocess.run([str(inno), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/SP-", "/NORESTART",
                        "/CURRENTUSER", "/PORTABLE=1", f"/DIR={work / 'inno'}"], check=True)
        def compile_setup(target, folder):
            folder.mkdir(exist_ok=True)
            (work / "current.txt").write_text(target, encoding="ascii")
            (work / "app" / "installed.json").write_text(
                json.dumps({"version": target, "public_key": public}), encoding="ascii")
            filename = installer_name(target)
            subprocess.run([str(work / "inno" / "ISCC.exe"), "/Qp", f"/DStage={work}", f"/DVersion={target}",
                            f"/O{folder}", f"/F{filename[:-4]}", str(TOOLS / "installer.iss")], check=True)
            print(folder / filename)

        if test_upgrade:
            compile_setup("0.0.0", out / "previous")
        compile_setup(version, out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("tag", help="vX.Y.Z")
    parser.add_argument("--preview", action="store_true", help="embed a throwaway key for local or PR tests")
    parser.add_argument("--test-upgrade", action="store_true", help="also build a same-key upgrade fixture")
    args = parser.parse_args()
    if args.test_upgrade and (not args.preview or args.tag == "v0.0.0"):
        parser.error("--test-upgrade requires --preview and a newer version")
    if args.preview:
        public = Ed25519PrivateKey.generate().public_key().public_bytes_raw().hex()
    else:
        public = os.environ["CMUX_UPDATE_PUBLIC_KEY"]
    build(args.tag, public, args.test_upgrade)
