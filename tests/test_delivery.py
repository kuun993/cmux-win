import hashlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app_paths
import updates


class DeliveryTests(unittest.TestCase):
    def test_checkout_stays_portable_and_installations_share_user_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertEqual(app_paths.data_directory(root, False), root)
            with patch.dict("os.environ", LOCALAPPDATA=tmp):
                for version in ("1.0.0", "2.0.0"):
                    self.assertEqual(app_paths.data_directory(root / version, True), root / "cmux-win")

    def test_stable_tags_and_numeric_version_order(self):
        self.assertGreater(updates.version_tuple("1.10.0"), updates.version_tuple("1.9.9"))
        for value in ("1.0", "1.02.0", "1.2.3-rc1", "1.0.0/evil", "1.0.0\n", "65536.0.0"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                updates.version_tuple(value)

    def test_auto_update_off_by_default_and_never_runs_from_source(self):
        with tempfile.TemporaryDirectory() as tmp, patch("updates.subprocess.Popen") as spawn:
            enabled = Path(tmp) / "enabled"
            with patch.object(updates, "ENABLED", enabled), patch.object(updates, "INSTALLED", True):
                updates.start_background()
                spawn.assert_not_called()
                updates.command(["enable"])
                with patch.object(updates, "INSTALLED", False):
                    updates.start_background()
                    spawn.assert_not_called()
                updates.command(["disable"])
                self.assertFalse(enabled.exists())


class SignedReleaseTests(unittest.TestCase):
    def setUp(self):
        try:
            from cryptography.exceptions import InvalidSignature
            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        except ImportError:
            self.skipTest("signature tests run in the Windows delivery workflow")
        self.bad_signature = InvalidSignature
        from windows.sign import sign

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.key = Ed25519PrivateKey.generate()
        self.public = self.key.public_key().public_bytes_raw().hex()
        self.name = "cmux-win-1.10.0-windows-x64.exe"
        self.data = b"test installer"
        self.exe = self.root / self.name
        self.exe.write_bytes(self.data)
        sign(self.exe, self.key, self.public)
        self.latest = dict(tag_name="v1.10.0", draft=False, prerelease=False)
        self.base = "https://github.com/kuun993/cmux-win/releases/download/v1.10.0/"
        self.assets = {self.base + path.name: path.read_bytes() for path in self.root.iterdir()}
        self.current = self.root / "current.txt"
        self.current.write_text("1.9.0")
        self.enterContext(patch.multiple(updates, PUBLIC_KEY=self.public, VERSION="1.9.0",
                                         CURRENT=self.current, DATA_DIR=self.root, ENABLED=self.root / "enabled"))
        self.urlopen = self.enterContext(patch("updates.urllib.request.urlopen", side_effect=self.open_url))
        self.run = self.enterContext(patch("updates.subprocess.run", side_effect=self.install))

    def open_url(self, url, timeout):
        if url == "https://api.github.com/repos/kuun993/cmux-win/releases/latest":
            return io.BytesIO(json.dumps(self.latest).encode())
        return io.BytesIO(self.assets[url])

    def install(self, argv, **kwargs):
        self.assertEqual(Path(argv[0]).read_bytes(), self.data)
        self.assertIn("/NOCLOSEAPPLICATIONS", argv)
        self.assertIn("/NORESTART", argv)
        self.assertIn("/VERYSILENT", argv)
        self.assertTrue(kwargs["check"])
        self.current.write_text("1.10.0")

    def test_checks_only_metadata_and_runs_verified_installation(self):
        self.latest["assets"] = [{"browser_download_url": "http://untrusted/evil.exe"}]
        self.assertIn("1.10.0", updates.update("check"))
        self.assertEqual(self.urlopen.call_count, 3)
        self.run.assert_not_called()
        updates.update("install")
        self.run.assert_called_once()
        self.assertFalse(Path(self.run.call_args.args[0][0]).exists())

    def test_signature_covers_hash_and_version_before_executing(self):
        for asset in ("SHA256SUMS.sig", "SHA256SUMS", self.name):
            with self.subTest(asset=asset), patch.dict(self.assets, {self.base + asset: b"modified"}):
                with self.assertRaises((self.bad_signature, ValueError)):
                    updates.update("install")
        digest = hashlib.sha256(self.data).hexdigest()
        old = f"{digest}  {self.name.replace('1.10.0', '1.8.0')}\n".encode()
        self.assets[self.base + "SHA256SUMS"] = old
        self.assets[self.base + "SHA256SUMS.sig"] = self.key.sign(old)
        with self.assertRaises(ValueError):
            updates.update("install")
        self.run.assert_not_called()

    def test_no_preview_downgrade_or_replay(self):
        for value in (dict(draft=True), dict(prerelease=True), dict(tag_name="v1.9.0"), dict(tag_name="v1.8.9")):
            with patch.dict(self.latest, value):
                updates.update("install")
        self.assertEqual(self.urlopen.call_count, 4)
        self.run.assert_not_called()

    def test_cancel_on_opt_out_or_concurrent_install(self):
        updates.update("auto")
        self.urlopen.assert_not_called()
        updates.ENABLED.touch()
        self.current.write_text("2.0.0")
        updates.update("auto")
        self.run.assert_not_called()

    def test_untrusted_signer_and_mid_download_opt_out(self):
        with patch.object(updates, "PUBLIC_KEY", "0" * 64), self.assertRaises(self.bad_signature):
            updates.update("install")
        updates.ENABLED.touch()

        def disable_before_install(url, timeout):
            if url.endswith(".exe"):
                updates.ENABLED.unlink()
            return self.open_url(url, timeout)

        self.urlopen.side_effect = disable_before_install
        updates.update("auto")
        self.run.assert_not_called()

    def test_installer_failure_leaves_existing_version_and_cleans_download(self):
        self.run.side_effect = subprocess.CalledProcessError(1, ["setup"])
        with self.assertRaises(subprocess.CalledProcessError):
            updates.update("install")
        self.assertEqual(self.current.read_text(), "1.9.0")
        self.assertFalse(Path(self.run.call_args.args[0][0]).exists())
