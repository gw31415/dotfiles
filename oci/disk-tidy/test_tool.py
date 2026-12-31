import json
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


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.root = home / "installs/new-tool/2"
        self.bins = self.root / "bin"
        self.bins.mkdir(parents=True)
        for name in ["newcmd", "aliascmd"]:
            cmd = self.bins / name
            cmd.write_text("#!/bin/sh\nexit 0\n")
            cmd.chmod(0o700)
        self.entry = {"installed": True, "active": True, "version": "2", "install_path": str(self.root)}
        self.rows = {"new-tool": [self.entry]}
        self.refs = {}
        for name, value in {"BIN": home / "bin", "STATE": home / "state.json",
                            "INSTALLS": home / "installs", "CONFIG": home}.items():
            self.enterContext(patch.object(tool, name, value))
        tool.BIN.mkdir()
        self.enterContext(patch.object(tool, "inventory", return_value=self.rows))
        self.enterContext(patch.object(tool, "sources", return_value=self.refs))
        self.enterContext(patch.object(tool, "restorable", return_value=True))
        self.enterContext(patch.object(tool, "active", return_value=False))
        self.enterContext(patch.object(tool.time, "time", return_value=time.time() + 20 * 86400))
        self.enterContext(patch.object(subprocess, "check_output", side_effect=lambda args, **kw:
            str(self.bins) if args[-1] == "bin-paths" else json.dumps(self.rows)))
        self.run_command = self.enterContext(patch.object(subprocess, "run"))

    def test_command_positions(self):
        line = "env MODE=import sh -c 'exec /home/test/.local/share/mise/shims/job --trash | next' # biome"
        self.assertEqual(list(tool.commands_in(line)), ["job", "next", "sh"])
        self.assertEqual(list(tool.commands_in("/opt/ci/bin/flyctl deploy")), [])
        self.assertEqual(list(tool.commands_in("mise run daily")), ["mise", "task:daily"])

    def test_shadowed_alias(self):
        path = self.bins / "aliascmd"
        owners = {"aliascmd": {"new-tool", "runtime"}}
        entries = {"runtime": (self.root, [path])}
        self.assertFalse(tool.shadowed(path, "new-tool", owners, entries, {}))
        self.assertTrue(tool.shadowed(path, "new-tool", owners, entries, {"runtime": "依存"}))
        with patch.object(tool, "restorable", return_value=False):
            self.assertFalse(tool.shadowed(path, "new-tool", owners, entries, {"runtime": "依存"}))

    def test_new_tool_and_alias(self):
        tool.tidy(False)
        self.run_command.assert_not_called()
        self.assertFalse(tool.STATE.exists())
        tool.tidy(True)
        self.run_command.assert_called_once_with(tool.MISE + ["uninstall", "-y", "new-tool@2"], check=True)
        self.assertEqual(tool.load(), {"newcmd": "new-tool", "aliascmd": "new-tool"})
        self.assertTrue((tool.BIN / "aliascmd").samefile(tool.SELF))
        self.rows.clear()
        tool.tidy(True)
        self.assertEqual(tool.load(), {})
        self.assertFalse((tool.BIN / "aliascmd").exists())

    def test_service_dependency_and_collision(self):
        for name in ("aliascmd", "new-tool"):
            self.refs[name] = "依存"
            tool.tidy(True)
            self.refs.clear()
        target = tool.BIN / "newcmd"
        target.write_text("owner")
        tool.tidy(True)
        self.assertEqual(target.read_text(), "owner")
        self.run_command.assert_not_called()

    def test_interpreter_is_protected_without_touching_atime(self):
        cmd = self.bins / "aliascmd"
        cmd.write_text("#!/usr/bin/env custom-runtime\n")
        tool.os.utime(cmd, (100, 100))
        self.assertIn("custom-runtime", tool.interpreters([cmd]))
        self.assertEqual(cmd.stat().st_atime, 100)

    def test_no_recovery_no_uninstall(self):
        with patch.object(tool, "restorable", return_value=False):
            tool.tidy(True)
        self.run_command.assert_not_called()
        self.assertFalse(tool.STATE.exists())

    def test_multiple_versions_and_recent_alias(self):
        self.rows["new-tool"].append(self.entry)
        tool.tidy(True)
        self.rows["new-tool"].pop()
        with patch.object(tool.time, "time", return_value=self.root.stat().st_ctime + 15 * 86400):
            future = self.root.stat().st_ctime + 12 * 86400
            tool.os.utime(self.bins / "aliascmd", (future, future))
            tool.tidy(True)
        self.run_command.assert_not_called()

    def test_new_dependency_wakes_sleeping_tool(self):
        tool.save({"newcmd": "new-tool"})
        self.entry["installed"] = False
        self.refs["newcmd"] = "依存"
        with patch.object(tool, "install") as install:
            tool.tidy(True)
            install.assert_called_once_with("new-tool")
        self.run_command.assert_not_called()


if __name__ == "__main__":
    unittest.main()
