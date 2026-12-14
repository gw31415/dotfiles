"""Exercise the handoff from a coordinator's separate local Git worktree."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "claude" / "research-dispatch.sh"
SKILL = "claude/plugins/dev/skills/research-before-implementation"
TASK = "restore-01"
CLAIM = f"claims/{TASK}.md"
RECORD = f"claims/{TASK}.research.md"
EVIDENCE = "NOT FOR PROMPT: reviewed synthetic evidence"


class ResearchDispatch(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.repo = self.root / "assigned code"
        self.coord = self.root / "private coordinator"
        self.repo.mkdir()
        home = self.root / "test home"
        home.mkdir()
        self.env = {
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home / "config"),
            "PATH": os.environ["PATH"],
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "Fixture",
            "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
            "GIT_COMMITTER_NAME": "Fixture",
            "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
        }
        self.git(self.repo, "init", "-q", "-b", "work/restore-01")
        self.write(self.repo, f"{SKILL}/SKILL.md", "---\nname: research-before-implementation\n---\n")
        self.write(self.repo, f"{SKILL}/references/record.md", "Required reference.\n")
        self.write(self.repo, "counter.py", "print(1)\n")
        self.base = self.commit(self.repo)
        self.git(self.repo, "worktree", "add", "-q", "-b", "coord/dispatch", str(self.coord), self.base)

    def git(self, repo, *args):
        return subprocess.run(
            ["git", "-C", str(repo), *args], env=self.env, check=True, capture_output=True, text=True
        ).stdout.strip()

    @staticmethod
    def write(repo, path, text):
        dest = repo / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(text, encoding="utf-8")

    def commit(self, repo):
        self.git(repo, "add", "-A")
        self.git(repo, "commit", "-qm", "synthetic checkpoint", "--allow-empty")
        return self.git(repo, "rev-parse", "HEAD")

    def packet(self, claim=None, record=None, *, no_record=False):
        metadata = dict(
            schema="1", id=TASK, base=self.base, skills_base=self.base, skills_path=SKILL
        )
        claim_data = dict(metadata, state="claimed", branch="work/restore-01", paths="counter.py",
                          research="ready", research_record=RECORD)
        claim_data.update(claim or {})
        self.write(self.coord, CLAIM, "".join(f"{k} = {v}\n" for k, v in claim_data.items()))
        if not no_record:
            record_data = dict(metadata, recorded_at="2026-12-14T06:24:00Z")
            record_data.update(record or {})
            self.write(self.coord, RECORD, "".join(f"{k} = {v}\n" for k, v in record_data.items())
                       + f"\n{EVIDENCE}\n")
        return self.commit(self.coord)

    def run_phase(self, phase, pin, task=TASK, worktree=None, coordinator=None, env=None):
        args = ["sh", str(SCRIPT), phase, str(worktree or self.repo), pin, task]
        if coordinator is not None:
            args += [str(coordinator)]
        return subprocess.run(
            args, env=env or self.env, capture_output=True, text=True, check=False, timeout=10,
        )

    def blocked(self, pin, reason, phase="implement", **kwargs):
        result = self.run_phase(phase, pin, **kwargs)
        self.assertEqual(result.returncode, 2, result)
        self.assertEqual(result.stdout, "")
        self.assertIn(reason, result.stderr)
        self.assertNotIn(EVIDENCE, result.stderr)

    def test_research_needs_no_record_and_does_not_emit_write_handoff(self):
        pin = self.packet({"research": "pending", "research_record": "pending"}, no_record=True)
        result = self.run_phase("research", pin)
        self.assertEqual(result.returncode, 0, result)
        self.assertIn(f"skill-body: {self.base}:{SKILL}/SKILL.md", result.stdout)
        self.assertIn(f"required-reference: {self.base}:{SKILL}/references/record.md", result.stdout)
        self.assertIn("編集せず", result.stdout)
        self.assertNotIn("research-record:", result.stdout)
        self.blocked(pin, "research")

    def test_ready_handoff_is_exact_private_and_read_only(self):
        pin = self.packet()
        index = self.repo / self.git(self.repo, "rev-parse", "--git-path", "index")
        before = (index.read_bytes(), index.stat().st_mtime_ns,
                  self.git(self.repo, "show-ref"))
        result = self.run_phase("implement", pin)
        self.assertEqual(result.returncode, 0, result)
        self.assertIn(f"code-base: {self.base}", result.stdout)
        self.assertIn(f"claim: {pin}:{CLAIM}", result.stdout)
        self.assertIn(f"research-record: {pin}:{RECORD}", result.stdout)
        self.assertIn("recorded-at: 2026-12-14T06:24:00Z", result.stdout)
        self.assertNotIn(EVIDENCE, result.stdout + result.stderr)
        self.assertEqual(before, (index.read_bytes(), index.stat().st_mtime_ns,
                                  self.git(self.repo, "show-ref")))
        self.assertEqual(self.git(self.repo, "status", "--porcelain"), "")

    def test_stale_claim_or_stale_evidence_base_has_no_handoff(self):
        pin = self.packet()
        self.write(self.repo, "counter.py", "print(2)\n")
        newer = self.commit(self.repo)
        self.blocked(pin, "base")
        self.blocked(self.packet({"base": newer}), "base")

    def test_missing_malformed_or_nonlocal_claim_reference_has_no_handoff(self):
        pin = self.packet()
        for reference in ("coord/dispatch", pin[:7], "f" * 40, self.base, "--help"):
            with self.subTest(reference=reference):
                self.blocked(reference, "claim" if reference == self.base else "CLAIM_SHA")
        self.blocked(pin, "claim id", task="../restore-01")
        self.blocked(self.packet({"base": f"{self.base}\nbase = {self.base}"}), "schema")
        # Examining a claim for review is not an implementation dispatch.
        self.assertIn("id = restore-01", self.git(self.repo, "show", f"{pin}:{CLAIM}"))

    def test_missing_forged_or_empty_record_cannot_use_ready_marker(self):
        self.blocked(self.packet(no_record=True), "record unavailable")
        self.blocked(self.packet({"research_record": "claims/other.research.md"}), "research_record")
        self.blocked(self.packet(record={"recorded_at": "2026-02-29T00:00:00Z"}), "recorded_at")
        self.blocked(self.packet(record={"id": "other-task"}), "id")
        self.packet()
        header, _ = (self.coord / RECORD).read_text().split("\n\n", 1)
        self.write(self.coord, RECORD, header + "\n\n  \n")
        self.blocked(self.commit(self.coord), "evidence body")
        (self.coord / RECORD).unlink()
        (self.coord / RECORD).symlink_to("untrusted evidence")
        self.blocked(self.commit(self.coord), "record unavailable")

    def test_matches_exact_skill_revision_and_requires_real_committed_reference(self):
        self.blocked(self.packet({"skills_path": "other/skill"}), "skills_path")
        self.blocked(self.packet({"skills_base": "f" * 40}), "skills_base")
        self.blocked(self.packet(record={"skills_base": "f" * 40}), "skills_base")
        (self.coord / SKILL / "references/record.md").unlink()
        incomplete = self.commit(self.coord)
        pin = self.packet({"skills_base": incomplete}, {"skills_base": incomplete})
        self.blocked(pin, "mandatory reference")

    def test_worktree_scope_and_tracking_cannot_be_overridden(self):
        pin = self.packet()
        self.blocked(pin, "base", worktree=self.coord)
        self.git(self.repo, "switch", "-c", "work/unassigned")
        self.blocked(pin, "branch")
        self.git(self.repo, "switch", "work/restore-01")
        self.blocked(pin, "overrides", env=dict(self.env, GIT_INDEX_FILE="different-index"))
        self.write(self.repo, "untracked.txt", "not clean\n")
        self.blocked(pin, "must be clean")
        self.blocked(pin, "must be clean", phase="research")
        (self.repo / "untracked.txt").unlink()
        self.git(self.repo, "update-index", "--assume-unchanged", "counter.py")
        self.blocked(pin, "index hides tracked paths")


    def test_independent_app_clone_needs_no_claim_or_skill_objects(self):
        app = self.root / "independent app"
        app.mkdir()
        self.git(app, "init", "-q", "-b", "work/app")
        self.write(app, "counter.py", "print(27)\n")
        app_base = self.commit(app)
        packet_fields = {"base": app_base, "branch": "work/app"}
        pin = self.packet(packet_fields, {"base": app_base})
        for revision in (pin, self.base):
            with self.assertRaises(subprocess.CalledProcessError):
                self.git(app, "cat-file", "-e", revision)
        self.blocked(pin, "CLAIM_SHA", worktree=app)
        self.blocked(pin, "COORDINATOR", worktree=app, coordinator=self.coord / "claims")
        for phase in ("research", "implement"):
            with self.subTest(phase=phase):
                result = self.run_phase(phase, pin, worktree=app, coordinator=self.coord)
                self.assertEqual(result.returncode, 0, result)
                self.assertIn(f"code-base: {app_base}", result.stdout)
                self.assertIn(f"skill-body: {self.base}:{SKILL}/SKILL.md", result.stdout)
                self.assertNotIn(EVIDENCE, result.stdout)
        self.blocked(self.packet(dict(packet_fields, skills_base=app_base), {"base": app_base}),
                     "skills_base", worktree=app, coordinator=self.coord)
        self.blocked(self.packet(packet_fields, {"base": app_base, "skills_base": app_base}),
                     "skills_base", worktree=app, coordinator=self.coord)
        self.write(app, "counter.py", "print(42)\n")
        self.commit(app)
        self.blocked(pin, "base", worktree=app, coordinator=self.coord)

    def test_filter_is_not_run_even_when_dirty_worktree_attributes_enable_it(self):
        pin = self.packet()
        marker = self.root / "filter was executed"
        for driver in ("clean", "process"):
            with self.subTest(driver=driver):
                key = f"filter.probe.{driver}"
                self.git(self.repo, "config", key, f'touch "{marker}"; exit 1')
                self.assertEqual(self.run_phase("implement", pin).returncode, 0)
                self.write(self.repo, ".gitattributes", "counter.py filter=probe\n")
                self.write(self.repo, "counter.py", "print(12345)\n")
                for phase in ("research", "implement"):
                    self.blocked(pin, "Git filter", phase=phase)
                self.assertFalse(marker.exists())
                (self.repo / ".gitattributes").unlink()
                self.write(self.repo, "counter.py", "print(1)\n")
                self.git(self.repo, "config", "--unset", key)

    def test_gitlink_is_rejected_on_either_side_of_index(self):
        path = "deps/unmaterialized"
        self.assertFalse((self.repo / path).exists())
        self.git(self.repo, "update-index", "--add", "--cacheinfo", f"160000,{self.base},{path}")
        index_only = self.packet()
        for phase in ("research", "implement"):
            self.blocked(index_only, "submodule", phase=phase)

        self.git(self.repo, "commit", "-qm", "pin an unmaterialized gitlink")
        head = self.git(self.repo, "rev-parse", "HEAD")
        head_only = self.packet({"base": head}, {"base": head})
        self.git(self.repo, "rm", "--cached", "--", path)
        self.assertEqual(self.git(self.repo, "diff", "--cached", "--name-status"), f"D\t{path}")
        self.assertFalse((self.repo / path).exists())
        for phase in ("research", "implement"):
            self.blocked(head_only, "submodule", phase=phase)

    def test_submodule_filter_is_not_run(self):
        marker = self.root / "submodule filter was executed"
        dep = self.repo / "dependency"
        dep.mkdir()
        self.git(dep, "init", "-q", "-b", "main")
        self.write(dep, "counter.py", "print(5)\n")
        dep_rev = self.commit(dep)
        self.git(self.repo, "update-index", "--add", "--cacheinfo", f"160000,{dep_rev},dependency")
        self.git(self.repo, "commit", "-qm", "pin nested worktree")
        pin = self.packet({"base": self.git(self.repo, "rev-parse", "HEAD")})
        self.git(dep, "config", "filter.probe.clean", f'touch "{marker}"; exit 1')
        self.write(dep, ".gitattributes", "counter.py filter=probe\n")
        self.write(dep, "counter.py", "print(5678)\n")
        self.blocked(pin, "submodule")
        self.assertFalse(marker.exists())


if __name__ == "__main__":
    unittest.main()
