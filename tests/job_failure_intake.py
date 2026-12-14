"""Use only a stub GitHub CLI; never run a model or connect to GitHub."""
import json
from contextlib import redirect_stdout
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest


ENTRY = Path(__file__).resolve().parents[1] / "oci/job-failure/dispatch"


class FailureIntake(unittest.TestCase):
    def setUp(self):
        area = tempfile.TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.root = Path(area.name)
        bindir = self.root / "bin"
        bindir.mkdir()
        fake = bindir / "gh"
        fake.write_text("""#!/usr/bin/python3
import json, os, sys
args = sys.argv[1:]
assert args[:6] == ["api", "--hostname", "github.com", "--method", "GET", "search/issues"]
assert args[6:10] == ["-f", "q=user:fixture is:issue is:open label:job-failure", "-F", "per_page=100"]
page = int(args[11].split("=")[1])
assert os.environ["GH_HOST"] == "github.com"
assert os.environ["GH_PROMPT_DISABLED"] == "1"
assert os.path.basename(os.getcwd()) == "job-failure-intake"
if os.environ["FAIL_HTTP"] == "yes":
    print("fixture-private-error", file=sys.stderr)
    sys.exit(1)
fixture = json.loads(os.environ["FIXTURE"])
if isinstance(fixture, dict):
    print(json.dumps(fixture))
else:
    start = (page-1)*100
    items = [{"number": r["number"], "repository_url":
              "https://api.github.com/repos/" + r["repository"]["nameWithOwner"]}
             for r in fixture[start:start+100]]
    print(json.dumps({"incomplete_results":False, "total_count":len(fixture), "items":items}))
""")
        fake.chmod(0o700)
        for name in ("claude", "git", "curl"):
            forbidden = bindir / name
            forbidden.write_text('#!/bin/sh\ntouch "$XDG_STATE_HOME/forbidden"\nexit 1\n')
            forbidden.chmod(0o700)
        self.state = self.root / "job-failure-intake"
        self.snapshot = self.state / "open.json"
        self.env = {
            "PATH": str(bindir) + ":/usr/bin:/bin",
            "XDG_STATE_HOME": str(self.root),
            "JOB_FAILURE_OWNER": "fixture",
            "GH_HOST": "untrusted.invalid",
        }

    def run_fixture(self, rows, failure=False):
        p = subprocess.run(
            [str(ENTRY)], env={
                **self.env, "FIXTURE": json.dumps(rows),
                "FAIL_HTTP": "yes" if failure else "no",
            },
            cwd=self.root, capture_output=True, text=True, timeout=5,
        )
        self.assertFalse((self.root / "forbidden").exists())
        return p

    @staticmethod
    def issue(repo="fixture/example", n=1):
        return {"number": n, "repository": {"nameWithOwner": repo},
                "body": "UNTRUSTED_TEST_DATA"}

    def test_index_is_private_idempotent_and_contains_only_typed_metadata(self):
        self.assertEqual(self.run_fixture([self.issue()]).returncode, 0)
        old = self.snapshot.read_bytes()
        self.assertEqual(self.run_fixture([self.issue()]).returncode, 0)
        self.assertEqual(self.snapshot.read_bytes(), old)
        self.assertEqual(stat.S_IMODE(self.state.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.snapshot.stat().st_mode), 0o600)
        self.assertEqual(json.loads(old)["open_issues"], [{"repository":"fixture/example", "number":1}])
        self.assertEqual(self.run_fixture([]).returncode, 0)
        self.assertEqual(json.loads(self.snapshot.read_text())["open_issues"], [])

    def test_failed_fetch_unknown_owner_or_cap_preserve_previous_snapshot(self):
        self.assertEqual(self.run_fixture([self.issue()]).returncode, 0)
        old = self.snapshot.read_bytes()
        for rows, fail in (([], True), ([self.issue("other/example")], False),
                           ([self.issue(), self.issue()], False),
                           ({"incomplete_results":True, "total_count":0, "items":[]}, False),
                           ({"incomplete_results":False, "total_count":2, "items":[]}, False),
                           ([self.issue()] * 200, False)):
            result = self.run_fixture(rows, fail)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(self.snapshot.read_bytes(), old)
            self.assertNotIn("fixture-private-error", result.stderr)

    def test_complete_second_page_is_included(self):
        result = self.run_fixture([self.issue(n=n) for n in range(1, 102)])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(json.loads(self.snapshot.read_text())["open_issues"]), 101)

    def test_sessionstart_does_not_emit_external_title_url_or_owners(self):
        hook = ENTRY.parents[2] / "files/claude-job-failures.py"
        spec = spec_from_file_location("job_hook", hook)
        module = module_from_spec(spec)
        spec.loader.exec_module(module)
        module.OWNER = "fixture"
        module.fetch = lambda: [
            {**self.issue(), "title":"UNTRUSTED_TEST_DATA", "url":"https://untrusted.invalid/"},
            self.issue("other/example"),
            self.issue("fixture/example\nbad"),
        ]
        out = StringIO()
        with redirect_stdout(out):
            module.report()
        self.assertIn("https://github.com/fixture/example/issues/1", out.getvalue())
        self.assertNotIn("UNTRUSTED", out.getvalue())
        self.assertNotIn("untrusted.invalid", out.getvalue())
        self.assertNotIn("other/", out.getvalue())
        self.assertNotIn("bad", out.getvalue())

    def test_symlink_directory_refused_without_changing_target(self):
        outside = self.root / "outside"
        outside.mkdir()
        self.state.symlink_to(outside)
        self.assertEqual(self.run_fixture([self.issue()]).returncode, 1)
        self.assertEqual(list(outside.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
