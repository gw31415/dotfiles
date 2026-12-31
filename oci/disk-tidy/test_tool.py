import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import tool


class IdleTests(unittest.TestCase):
    def test_recent_or_running(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            binary = root / "test"
            binary.symlink_to("/bin/true")
            future = time.time() + 60
            self.assertFalse(tool.idle(root, [binary], future))
            binary.unlink()
            binary.write_text("#!/bin/sh\nwhile :; do :; done\n")
            binary.chmod(0o700)
            self.assertFalse(tool.idle(root, [binary], time.time() - 14 * 86400))
            with patch.object(tool, "active", return_value=False):
                self.assertTrue(tool.idle(root, [binary], future))
                self.assertFalse(tool.idle(root, [root / "missing"], future))
            with subprocess.Popen([binary]) as proc:
                try:
                    self.assertTrue(tool.active(root))
                    self.assertFalse(tool.idle(root, [binary], future))
                finally:
                    proc.terminate()


if __name__ == "__main__":
    unittest.main()
