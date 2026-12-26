"""Exercise Windows credential persistence without touching the trading account."""
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import credentials


@unittest.skipUnless(os.name == "nt", "Requires Windows DPAPI")
class CredentialsTest(unittest.TestCase):
    def test_pipe_and_unattended_login(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            local = root / "backend" / ".local"
            local.mkdir(parents=True)
            root = root / "backend"
            (local / "simnow.json").write_text('{"user":"test"}', encoding="utf8")
            shutil.copy(credentials.__file__, root / "credentials.py")
            secret = secrets.token_hex(14).encode()
            for data, ok in [(secret, True), (b"", False), (b"x"*41, False),
                             (b"two\nlines", False)]:
                proc = subprocess.run([sys.executable, "credentials.py", "--stdin"],
                                      cwd=root, input=data, capture_output=True, timeout=10)
                self.assertEqual(proc.returncode == 0, ok)
                self.assertFalse(secret in proc.stdout + proc.stderr)
                self.assertFalse(secret in (local / "simnow.dpapi").read_bytes())
                with patch.object(credentials, "LOCAL", local), patch.object(
                        credentials, "prompt", side_effect=AssertionError("unexpected prompt")):
                    self.assertTrue(credentials.password_for({"user": "test"}).encode() == secret)
                    with self.assertRaises(OSError):
                        credentials.password_for({"user": "other"})
