"""公開済みの目録とテスト用ホームだけでアダプターを検証する。"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class Skills(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve() / "test user"
        self.repo = self.home / ".config/mise"
        self.link = self.home / ".agents/skills/rex"
        for folder in ("claude", "pi", "macos", "oci"):
            shutil.copytree(ROOT / folder / "plugins", self.repo / folder / "plugins")
        shutil.copytree(ROOT / ".claude-plugin", self.repo / ".claude-plugin")
        for name in ("skills-check.sh", "skills.py"):
            shutil.copyfile(ROOT / "claude" / name, self.repo / "claude" / name)

    def cli(self, *args, ok=True):
        result = subprocess.run(["sh", "claude/skills-check.sh", *args], cwd=self.repo,
                                env={"PATH": os.environ["PATH"], "HOME": str(self.home)},
                                text=True, capture_output=True)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        return result.stdout

    def test_offline(self):
        self.assertIn("external mekiki", self.cli())
        self.assertIn("--plugin-dir", self.cli("claude", "dev"))
        self.cli("claude", "mekiki", ok=False)
        self.cli("codex", "../rex", "--apply", ok=False)
        self.cli("codex", "rex")
        self.assertFalse(self.link.parent.exists())
        self.cli("codex", "rex", "--apply")
        self.assertIn("ok", self.cli("codex", "rex", "--apply"))
        self.assertEqual(self.link.readlink(), self.repo / "oci/plugins/oci/skills/rex")
        self.assertFalse((self.home / ".claude").exists())

    def test_conflicts(self):
        self.link.mkdir(parents=True)
        self.cli("codex", "rex", "--apply", ok=False)
        self.link.rmdir()
        self.link.symlink_to("unmanaged")
        self.cli("codex", "rex", "--apply", ok=False)
        self.assertEqual(self.link.readlink(), Path("unmanaged"))
        self.link.unlink()
        self.link.parent.rmdir()
        self.link.parent.symlink_to(self.home)
        self.cli("codex", "rex", "--apply", ok=False)
        self.assertFalse((self.home / "rex").is_symlink())

    def test_invalid_catalog(self):
        path = self.repo / ".claude-plugin/marketplace.json"
        data = json.loads(path.read_text())
        data["plugins"].append(data["plugins"][0])
        path.write_text(json.dumps(data))
        self.cli(ok=False)


if __name__ == "__main__":
    unittest.main()
