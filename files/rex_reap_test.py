"""rex-reap.py のペインの分け方と、消すかどうかの決め方のテスト。

python3 files/rex_reap_test.py (Rex が無くても走る)。
"""

import contextlib
import importlib.util
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location(
    "rr", os.path.join(os.path.dirname(os.path.abspath(__file__)), "rex-reap.py")
)
rr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rr)


def proc(child, fg=None, last_exit=None):
    fg = fg or child
    return {
        "last_exit": last_exit,
        "child": {"pid": child[0], "name": child[1]},
        "foreground": {"pid": fg[0], "name": fg[1]},
    }


def table(*rows):
    return rr.parse_processes("\n".join(
        f"{pid} {parent} {stat} {tty} Mon Dec 14 06:00:00 2026 {name} {args}"
        for pid, parent, stat, tty, name, args in rows
    ))


DASH = (10, 1, "Ss+", "pts/1", "sh", "-sh")
GIT = (11, 10, "S+", "pts/1", "git", "git show HEAD")
WRAPPER = (12, 11, "S+", "pts/1", "sh", "/bin/sh -c hunk pager hunk pager")
HUNK = (13, 12, "Sl+", "pts/1", "hunk", "hunk pager")
LESS = (14, 13, "S+", "pts/1", "less", "less -R")
DASH_PROCESS = proc((10, "dash"))
PAGER_TREE = (DASH, GIT, WRAPPER, HUNK, LESS)


class BlockStateTest(unittest.TestCase):
    def setUp(self):
        patch = mock.patch.object(rr, "process_argv", side_effect=lambda p: p.args.split())
        patch.start()
        self.addCleanup(patch.stop)

    def state(self, process, *rows, screen=""):
        return rr.block_state(process, table(*rows), screen)[0]

    def test_dash_can_mask_a_read_only_git_pager(self):
        self.assertEqual(self.state(DASH_PROCESS, *PAGER_TREE), "pager")
        self.assertEqual(self.state(DASH_PROCESS, *PAGER_TREE[:-1]), "pager")

    def test_noninteractive_shell_must_be_a_single_proven_command(self):
        with mock.patch.object(rr.sys, "platform", "linux"):
            for command, expected in [
                ("git show HEAD", "pager"),
                ("git show HEAD; make release", "running"),
                ("git show HEAD && make release", "running"),
                ("git show HEAD; :", "running"),
                ("echo \'git show HEAD\'", "running"),
                ("git show HEAD > file", "running"),
            ]:
                with self.subTest(command=command):
                    shell = (*DASH[:-1], f"sh -c {command}")
                    def argv(p):
                        return ["sh", "-c", command] if p.pid == 10 else p.args.split()
                    with mock.patch.object(rr, "process_argv", side_effect=argv):
                        self.assertEqual(self.state(DASH_PROCESS, shell, *PAGER_TREE[1:]), expected)

    def test_unsafe_tree_is_kept(self):
        for parent, tty in ((1, "pts/1"), (10, "?"), (10, "pts/1"), (14, "pts/1")):
            with self.subTest(parent=parent, tty=tty):
                extra = (15, parent, "S", tty, "nvim", "nvim release-notes")
                self.assertEqual(self.state(DASH_PROCESS, *PAGER_TREE, extra), "running")
        shell_redirect = (*WRAPPER[:-1], "/bin/sh -c hunk pager > file")
        self.assertEqual(self.state(DASH_PROCESS, DASH, GIT, shell_redirect, HUNK), "running")
        for command in ("git -p branch -D work", "git config x y", "git diff --out=path", "git show --ext-diff"):
            with self.subTest(command=command):
                self.assertEqual(self.state(DASH_PROCESS, DASH, (*GIT[:-1], command), WRAPPER, HUNK), "running")

    def test_unverified_inventory_is_kept(self):
        self.assertEqual(self.state(DASH_PROCESS, *PAGER_TREE[1:]), "running")
        self.assertEqual(self.state(proc((10, "bash")), *PAGER_TREE), "running")
        self.assertEqual(self.state(proc((10, "dash"), (20, "hunk")), *PAGER_TREE), "running")
        self.assertEqual(rr.block_state(DASH_PROCESS, None, "(END)")[0], "running")
        self.assertIsNone(rr.parse_processes("not a process"))
        row = "1 0 Ss+ pts/3 Mon Dec 14 06:00:00 2026 fish -fish"
        self.assertIsNone(rr.parse_processes(row + "\n" + row))

    def test_sleeping_shell_alone_or_suspended_pager_is_not_idle(self):
        self.assertEqual(self.state(DASH_PROCESS, (*DASH[:-1], "sh -c read x")), "running")
        for stat in ("R+", "T+", "S"):
            less = (*LESS[:2], stat, *LESS[3:])
            self.assertEqual(self.state(DASH_PROCESS, *PAGER_TREE[:-1], less), "running")

    def test_known_direct_pager(self):
        for pager in ("hunk", "less", "more", "most"):
            row = (11, 10, "S+", "pts/1", pager, pager)
            self.assertEqual(self.state(proc((10, "dash"), (11, pager)), DASH, row), "pager")
            self.assertEqual(self.state(DASH_PROCESS, DASH, row), "running")

    def test_prompt_requires_a_lone_interactive_shell(self):
        fish = (10, 1, "Ss+", "pts/1", "fish", "-fish")
        self.assertEqual(self.state(proc((10, "fish")), fish, screen="~\n( 'u') =3"), "prompt")
        self.assertEqual(self.state(proc((10, "fish")), (*fish[:-1], "fish -c read"), screen="~\n( 'u') =3"), "running")
        zsh = (10, 1, "Ss+", "pts/1", "zsh", "-zsh")
        self.assertEqual(self.state(proc((10, "-zsh")), zsh, screen="host%"), "prompt")

    def test_mac_login_wrapped_prompt_requires_the_actual_fish_prompt(self):
        login = (10, 1, "Ss", "ttys000", "login", "login -fp example")
        fish = (11, 10, "S+", "ttys000", "fish", "-fish")
        process = proc((10, "login"), (11, "fish"))
        self.assertEqual(self.state(process, login, fish, screen="~\n( 'u') =3"), "prompt")
        self.assertEqual(self.state(process, login, fish, screen="answer? "), "running")

    def test_ended_does_not_depend_on_an_os_process(self):
        self.assertEqual(rr.block_state(proc((1, "sh"), last_exit={"exit_code": 0}), None, "")[0], "ended")
        self.assertEqual(rr.block_state(None, None, "")[0], "running")


class DecideTest(unittest.TestCase):
    def test_running_is_kept_and_forgotten(self):
        self.assertEqual(rr.decide(["ended", "running"], "a", {"fp": "a", "since": 0}, 10**6), (False, None))

    def test_first_sight_starts_the_clock(self):
        self.assertEqual(rr.decide(["ended"], "a", None, 100), (False, {"fp": "a", "since": 100}))

    def test_ended_after_grace(self):
        rec = {"fp": "a", "since": 100}
        self.assertEqual(rr.decide(["ended"], "a", rec, 100 + rr.ENDED_GRACE - 1)[0], False)
        self.assertEqual(rr.decide(["ended"], "a", rec, 100 + rr.ENDED_GRACE)[0], True)

    def test_prompt_waits_for_idle_limit(self):
        rec = {"fp": "a", "since": 100}
        self.assertEqual(rr.decide(["prompt", "ended"], "a", rec, 100 + rr.ENDED_GRACE)[0], False)
        self.assertEqual(rr.decide(["prompt"], "a", rec, 100 + rr.IDLE_LIMIT)[0], True)

    def test_pager_waits_for_idle_limit(self):
        rec = {"fp": "a", "since": 100}
        self.assertEqual(rr.decide(["pager"], "a", rec, 100 + rr.ENDED_GRACE)[0], False)
        self.assertEqual(rr.decide(["pager"], "a", rec, 100 + rr.IDLE_LIMIT - 1)[0], False)
        self.assertEqual(rr.decide(["pager"], "a", rec, 100 + rr.IDLE_LIMIT)[0], True)
        self.assertEqual(rr.decide(["pager", "ended"], "a", rec, 100 + rr.ENDED_GRACE)[0], False)
        self.assertEqual(rr.decide(["pager", "ended"], "a", rec, 100 + rr.IDLE_LIMIT)[0], True)

    def test_pager_with_running_is_kept(self):
        self.assertEqual(rr.decide(["pager", "running"], "a", {"fp": "a", "since": 0}, 10**6), (False, None))

    def test_change_restarts_the_clock(self):
        rec = {"fp": "a", "since": 100}
        self.assertEqual(rr.decide(["prompt"], "b", rec, 100 + rr.IDLE_LIMIT), (False, {"fp": "b", "since": 100 + rr.IDLE_LIMIT}))
        self.assertEqual(rr.decide(["pager"], "b", rec, 100 + rr.IDLE_LIMIT), (False, {"fp": "b", "since": 100 + rr.IDLE_LIMIT}))

    def test_no_blocks(self):
        self.assertEqual(rr.decide([], "a", None, 0), (False, None))


SID = "session:00000000-0000-0000-0000-000000000001"
OTHER_ID = "session:00000000-0000-0000-0000-000000000002"


class CaptureTest(unittest.TestCase):
    def test_distinct_id_paths_are_private_and_replace_without_following_links(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            state = root / "state.json"
            rr.save_capture(SID, ["one", "two"], state)
            rr.save_capture(OTHER_ID, ["other"], state)
            directory = root / "captures"
            left = directory / (SID.removeprefix("session:") + ".log")
            right = directory / (OTHER_ID.removeprefix("session:") + ".log")
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(left.stat().st_mode), 0o600)
            self.assertEqual(left.read_text(), "one\ntwo")
            self.assertEqual(right.read_text(), "other")
            left.unlink()
            left.symlink_to(right)
            rr.save_capture(SID, ["replacement"], state)
            self.assertFalse(left.is_symlink())
            self.assertEqual(left.read_text(), "replacement")
            self.assertEqual(right.read_text(), "other")

    def test_rejects_shared_or_symlinked_spool_and_bad_id(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            state = root / "state.json"
            shared = root / "shared"
            shared.mkdir()
            shared.chmod(0o755)
            directory = root / "captures"
            directory.symlink_to(shared, target_is_directory=True)
            with self.assertRaises(PermissionError):
                rr.save_capture(SID, ["secret"], state)
            directory.unlink()
            directory.mkdir()
            directory.chmod(0o755)
            with self.assertRaises(PermissionError):
                rr.save_capture(SID, ["secret"], state)
            with self.assertRaises(ValueError):
                rr.save_capture("session:../escape", ["secret"], state)
            self.assertEqual(list(directory.iterdir()), [])


class MainTest(unittest.TestCase):
    def test_main_skips_unmanaged_before_capture_and_saves_before_kill(self):
        sessions = [
            {"session_id": OTHER_ID, "label": "blog-review"},
            {"session_id": "session:invalid", "label": "claude-other"},
            {"session_id": SID, "label": "claude-done"},
        ]
        events = []
        with contextlib.ExitStack() as stack:
            def patch(name, **kwargs):
                return stack.enter_context(mock.patch.object(rr, name, **kwargs))
            stack.enter_context(mock.patch.object(rr.sys, "argv", ["rex-reap.py"]))
            stack.enter_context(mock.patch.object(rr.time, "time", return_value=rr.IDLE_LIMIT))
            patch("find_rex", return_value="/usr/bin/rex")
            patch("rex_json", return_value={"sessions": sessions})
            patch("session_label", return_value="claude-done")
            scan = patch("scan_session", return_value=(["ended"], "fp", ["ok"]))
            patch("process_snapshot", return_value=None)
            patch("load_state", return_value={SID: {"fp": "fp", "since": 0}})
            patch("save_state")
            patch("save_capture", side_effect=lambda sid, screens: events.append(("saved", sid, screens)))
            patch("rex", side_effect=lambda *a: (events.append(a) or 0, ""))
            stack.enter_context(mock.patch("builtins.print"))
            rr.main()

        self.assertEqual([call.args[0] for call in scan.call_args_list], [SID, SID])
        self.assertEqual(events, [("saved", SID, ["ok"]), ("kill", SID)])

    def test_does_not_kill_if_state_changed_or_capture_failed(self):
        first = (["pager"], "fp", ["diff"])
        for current, label, error in (
            ((["running"], "changed", ["busy"]), "claude-example", None),
            (first, "user-example", None),
            (None, "claude-example", None),
            (first, "claude-example", OSError("cannot write")),
        ):
            with self.subTest(label=label, error=error), contextlib.ExitStack() as stack:
                def patch(name, **kwargs):
                    return stack.enter_context(mock.patch.object(rr, name, **kwargs))
                stack.enter_context(mock.patch.object(rr.sys, "argv", ["rex-reap.py"]))
                stack.enter_context(mock.patch.object(rr.time, "time", return_value=rr.IDLE_LIMIT))
                stack.enter_context(mock.patch("builtins.print"))
                patch("find_rex", return_value="/usr/bin/rex")
                patch("rex_json", return_value={"sessions": [{"session_id": SID, "label": "claude-example"}]})
                patch("session_label", return_value=label)
                patch("scan_session", side_effect=[first, current])
                patch("process_snapshot", return_value=None)
                patch("load_state", return_value={SID: {"fp": "fp", "since": 0}})
                patch("save_state")
                cap = patch("save_capture", side_effect=error)
                rex = patch("rex")
                rr.main()
                self.assertEqual(cap.call_count, int(error is not None))
                rex.assert_not_called()


class ScanTest(unittest.TestCase):
    def test_process_change_restarts_age_even_with_an_identical_screen(self):
        block = {"blocks": [{"block_id": "block:sys"}]}
        modified = (*GIT[:-1], "git show main")
        with (mock.patch.object(rr, "rex_json", side_effect=[block, DASH_PROCESS] * 2),
              mock.patch.object(rr, "rex", return_value=(0, "same screen")),
              mock.patch.object(rr, "process_argv", side_effect=lambda p: p.args.split())):
            before = rr.scan_session("session:sys", lambda: table(*PAGER_TREE))
            after = rr.scan_session("session:sys", lambda: table(DASH, modified, WRAPPER, HUNK, LESS))
        self.assertEqual(before[0], ["pager"])
        self.assertEqual(after[0], ["pager"])
        self.assertNotEqual(before[1], after[1])
        self.assertFalse(rr.decide(after[0], after[1], {"fp": before[1], "since": 0}, rr.IDLE_LIMIT)[0])


if __name__ == "__main__":
    unittest.main()
