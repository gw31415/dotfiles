"""OCI のジョブ worktree を使い捨て Git リポジトリで確認する。"""
from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest

CLI = Path(__file__).resolve().parents[1] / "oci" / "agent-worktree.py"


class Worktree(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = self.tmp / "repo"
        self.git("init", "-q", "-b", "main", str(self.repo), cwd=self.tmp)
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        (self.repo / "tracked").write_text("base")
        (self.repo / ".gitignore").write_text("ignored\n")
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD")
        self.root = self.tmp / "private"
        self.root.mkdir(mode=0o700)

    def git(self, *args, cwd=None):
        return subprocess.check_output(["git", *args], cwd=cwd or self.repo, text=True).strip()

    def cli(self, action, job, ref, ok=True):
        result = subprocess.run(
            [sys.executable, str(CLI), action, str(self.repo), str(self.root), job, ref],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode == 0, ok, result.stdout + result.stderr)
        return json.loads(result.stdout) if ok else result.stderr

    def test_isolated_and_retained(self):
        one = Path(self.cli("create", "job-a", self.base)["path"])
        two = Path(self.cli("create", "job-b", self.base)["path"])
        self.assertEqual(self.git("rev-parse", "HEAD", cwd=one), self.base)
        self.assertEqual(self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=two), "HEAD")
        (one / "tracked").write_text("changed")
        self.assertEqual((two / "tracked").read_text(), "base")
        self.assertEqual((self.repo / "tracked").read_text(), "base")
        self.cli("finish", "job-a", "refs/heads/main", ok=False)
        self.git("commit", "-qam", "change", cwd=one)
        self.cli("finish", "job-a", "refs/heads/main", ok=False)
        self.git("merge", "--ff-only", self.git("rev-parse", "HEAD", cwd=one))
        self.cli("finish", "job-a", "refs/heads/main")
        self.assertFalse(one.exists())
        self.assertTrue(two.is_dir())

    def test_refuses_foreign_ignored_duplicate_and_unsafe(self):
        self.cli("create", "../../escape", self.base, ok=False)
        self.cli("create", "by-branch", "main", ok=False)
        one = Path(self.cli("create", "job-a", self.base)["path"])
        self.cli("create", "job-a", self.base, ok=False)
        (one / "ignored").write_text("preserve")
        self.cli("finish", "job-a", "refs/heads/main", ok=False)
        self.assertTrue((one / "ignored").exists())
        foreign = self.root / "foreign"
        self.git("worktree", "add", "--detach", str(foreign), self.base)
        self.cli("finish", "foreign", "refs/heads/main", ok=False)
        self.assertTrue(foreign.is_dir())


if __name__ == "__main__":
    unittest.main()
