"""公開済みの目録とテスト用ホームだけでアダプターを検証する。"""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]


class Skills(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve() / "test user"
        self.repo = self.home / ".config/mise"
        self.link = self.home / ".agents/skills/rex"
        (self.repo / "restore").mkdir(parents=True)
        shutil.copyfile(ROOT / "restore/source.py", self.repo / "restore/source.py")
        for folder in ("claude", "pi", "macos", "oci"):
            shutil.copytree(ROOT / folder / "plugins", self.repo / folder / "plugins")
        shutil.copytree(ROOT / ".claude-plugin", self.repo / ".claude-plugin")
        for name in ("skills-check.sh", "skills.py"):
            shutil.copyfile(ROOT / "claude" / name, self.repo / "claude" / name)

        self.env = {"DOTFILES_PYTHON": sys.executable, "HOME": str(self.home), "PATH": f"{Path(sys.executable).parent}:/usr/bin:/bin"}
        for args in (["init", "-q"], ["add", "."], ["-c", "user.name=test", "-c",
                     "user.email=test@example.invalid", "commit", "-qm", "fixture"]):
            subprocess.run(["git", *args], cwd=self.repo, env=self.env, check=True)

    def cli(self, *args, ok=True):
        result = subprocess.run(["sh", "claude/skills-check.sh", *args], cwd=self.repo,
                                env=self.env,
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

    def test_revision(self):
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.repo,
                                      env=self.env, text=True).strip()
        shim = self.home / "shims/python3"
        shim.parent.mkdir()
        shim.write_text("#!/bin/sh\nexit 99\n")
        shim.chmod(0o755)
        self.env["PATH"] = f"{shim.parent}:/usr/bin:/bin"
        self.cli("--revision", sha)
        self.cli("codex", "rex")
        self.cli("--revision", "old", ok=False)
        self.cli("--revision", "", ok=False)
        (self.repo / "oci/plugins/oci/skills/rex/notes").touch()
        self.cli("--revision", sha, ok=False)
        del self.env["DOTFILES_PYTHON"]
        self.cli(ok=False)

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

    def test_extra(self):
        extra = self.repo / "oci/plugins/oci/skills/rex/__pycache__"
        extra.mkdir()
        self.cli("codex", "rex", "--apply", ok=False)
        extra.rmdir()
        extra.symlink_to(self.home)
        self.cli("claude", "oci", ok=False)
        self.assertFalse(self.link.is_symlink())

    def test_yaml(self):
        path = self.repo / "claude/plugins/dotfiles/skills/reach/SKILL.md"
        lines = path.read_text().splitlines()
        for value in ("実行場所: oci", '"unfinished', "abc # comment", "[x", "null"):
            lines[2] = "description: " + value
            path.write_text("\n".join(lines))
            self.cli(ok=False)

    def test_missing_or_escaped_packaged_reference_is_rejected(self):
        skill = self.repo / "oci/plugins/oci/skills/agent-harness/SKILL.md"
        original = skill.read_text()
        for link in ("references/missing.md", "../rex/SKILL.md", "/etc/passwd"):
            with self.subTest(link=link):
                skill.write_text(original + f"\n[required]({link})\n")
                self.cli(ok=False)

    def test_packaged_reference_cannot_be_a_symlink(self):
        skill = self.repo / "oci/plugins/oci/skills/agent-harness/SKILL.md"
        link = skill.parent / "linked.md"
        link.symlink_to(self.repo / "oci/plugins/oci/skills/rex/SKILL.md")
        skill.write_text(skill.read_text() + "\n[required](linked.md)\n")
        self.cli(ok=False)

    def test_literals_external_links_and_heading_do_not_require_files(self):
        skill = self.repo / "oci/plugins/oci/skills/agent-harness/SKILL.md"
        skill.write_text(skill.read_text() + """
[external](https://example.invalid/path)
[heading](#heading)
Example: `[example](not-a-file.md)`
```md
[example](also-not-a-file.md)
```
""")
        self.cli()

    def test_invalid_catalog(self):
        path = self.repo / ".claude-plugin/marketplace.json"
        data = json.loads(path.read_text())
        data["plugins"].append(data["plugins"][0])
        path.write_text(json.dumps(data))
        self.cli(ok=False)


if __name__ == "__main__":
    unittest.main()
