"""Sign one tested installer. Never give the build or PR jobs the release key."""
import hashlib
import os
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey


def sign(installer, key, public):
    if key.public_key().public_bytes_raw().hex() != public:
        raise ValueError("The signing key does not match the embedded update key")
    with installer.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    sums = f"{digest}  {installer.name}\n".encode("ascii")
    (installer.parent / "SHA256SUMS").write_bytes(sums)
    (installer.parent / "SHA256SUMS.sig").write_bytes(key.sign(sums))


if __name__ == "__main__":
    installer, = Path("dist").glob("cmux-win-*-windows-x64.exe")
    key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(os.environ["CMUX_UPDATE_PRIVATE_KEY"]))
    sign(installer, key, os.environ["CMUX_UPDATE_PUBLIC_KEY"])
