"""rex-reap.py のペインの分け方と、消すかどうかの決め方のテスト。

python3 files/rex_reap_test.py (Rex が無くても走る)。
"""

import contextlib
import importlib.util
import os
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


class TargetTest(unittest.TestCase):
    def test_user_prefix_is_never_targeted(self):
        self.assertFalse(rr.is_target("user-session", ["pager"]))
        self.assertFalse(rr.is_target("user-session", ["ended"]))
        self.assertFalse(rr.is_target("user-work", ["prompt"]))

    def test_claude_prefix_is_always_targeted(self):
        self.assertTrue(rr.is_target("claude-abc", ["ended"]))
        self.assertTrue(rr.is_target("claude-abc", ["prompt"]))
        self.assertTrue(rr.is_target("claude-abc", ["pager"]))

    def test_other_labels_require_pager(self):
        self.assertTrue(rr.is_target("rin-abc", ["pager"]))
        self.assertTrue(rr.is_target("blog-xyz", ["ended", "pager"]))
        self.assertFalse(rr.is_target("rin-abc", ["ended"]))
        self.assertFalse(rr.is_target("blog-xyz", ["prompt"]))
        self.assertFalse(rr.is_target("", ["running"]))
        self.assertTrue(rr.is_target("", ["pager"]))


class MainTest(unittest.TestCase):
    def test_main_scope_and_log_before_kill(self):
        now = 100 + rr.IDLE_LIMIT
        sessions = [
            {"session_id": "s-user", "label": "user-session"},
            {"session_id": "s-rin-pager", "label": "rin-diff"},
            {"session_id": "s-rin-prompt", "label": "rin-shell"},
            {"session_id": "s-rin-busy", "label": "rin-busy"},
            {"session_id": "s-claude-ended", "label": "claude-done"},
        ]
        scan_results = {
            "s-rin-pager": (["pager"], "fp1", ["diff output"]),
            "s-rin-prompt": (["prompt"], "fp2", ["$ "]),
            "s-rin-busy": (["pager", "running"], "fp3", ["diff", "make"]),
            "s-claude-ended": (["ended"], "fp4", ["ok"]),
        }
        old_state = {
            "s-user": {"fp": "fp0", "since": 0},
            "s-rin-pager": {"fp": "fp1", "since": 100},
            "s-rin-prompt": {"fp": "fp2", "since": 100},
            "s-rin-busy": {"fp": "fp3", "since": 100},
            "s-claude-ended": {"fp": "fp4", "since": 100},
        }
        scanned_ids = []
        events = []

        def fake_scan(sid, snapshot):
            scanned_ids.append(sid)
            return scan_results[sid]

        def fake_rex(*argv):
            events.append(("rex", argv))
            return 0, ""

        saved = {}

        def fake_save(state):
            saved.update(state)

        written = {}

        def tracking_open(path, *args, **kwargs):
            events.append(("open", path))
            handle = mock.MagicMock()
            handle.__enter__.return_value = handle
            handle.write.side_effect = lambda data: written.setdefault(path, []).append(data)
            return handle

        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(rr.sys, "argv", ["rex-reap.py"]))
            stack.enter_context(mock.patch.object(rr, "find_rex", return_value="/usr/bin/rex"))
            stack.enter_context(mock.patch.object(rr, "rex_json", return_value={"sessions": sessions}))
            stack.enter_context(mock.patch.object(rr, "scan_session", side_effect=fake_scan))
            stack.enter_context(mock.patch.object(rr, "process_snapshot", return_value=None))
            stack.enter_context(mock.patch.object(rr, "load_state", return_value=old_state))
            stack.enter_context(mock.patch.object(rr, "save_state", side_effect=fake_save))
            stack.enter_context(mock.patch.object(rr, "rex", side_effect=fake_rex))
            stack.enter_context(mock.patch.object(rr.time, "time", return_value=now))
            stack.enter_context(mock.patch("builtins.open", side_effect=tracking_open))
            stack.enter_context(mock.patch("builtins.print"))
            rr.main()

        self.assertNotIn("s-user", scanned_ids)
        self.assertEqual(
            events,
            [
                ("open", "/tmp/rex_exec-rin-diff.log"),
                ("rex", ("kill", "s-rin-pager")),
                ("open", "/tmp/rex_exec-claude-done.log"),
                ("rex", ("kill", "s-claude-ended")),
            ],
        )
        self.assertEqual(
            written,
            {
                "/tmp/rex_exec-rin-diff.log": ["diff output"],
                "/tmp/rex_exec-claude-done.log": ["ok"],
            },
        )
        self.assertEqual(saved, {})

    def test_does_not_kill_if_new_work_or_renaming_occurred_after_first_scan(self):
        first = (["pager"], "fingerprint", ["diff output"])
        for current, live_label in [
            ((["running"], "changed", ["writer started"]), "claude-example"),
            ((["pager"], "different PID", ["same screen"]), "claude-example"),
            (None, "claude-example"),
            (first, "user-example"),
        ]:
            with self.subTest(current=current, label=live_label), contextlib.ExitStack() as stack:
                stack.enter_context(mock.patch.object(rr.sys, "argv", ["rex-reap.py"]))
                stack.enter_context(mock.patch.object(rr, "find_rex", return_value="/usr/bin/rex"))
                stack.enter_context(mock.patch.object(rr, "rex_json", return_value={
                    "sessions": [{"session_id": "s-example", "label": "claude-example"}],
                }))
                stack.enter_context(mock.patch.object(rr, "session_label", return_value=live_label))
                stack.enter_context(mock.patch.object(rr, "scan_session", side_effect=[first, current]))
                stack.enter_context(mock.patch.object(rr, "process_snapshot", return_value=None))
                stack.enter_context(mock.patch.object(rr, "load_state", return_value={
                    "s-example": {"fp": "fingerprint", "since": 0},
                }))
                stack.enter_context(mock.patch.object(rr.time, "time", return_value=rr.IDLE_LIMIT))
                op = stack.enter_context(mock.patch("builtins.open"))
                rex = stack.enter_context(mock.patch.object(rr, "rex"))
                saved = stack.enter_context(mock.patch.object(rr, "save_state"))
                rr.main()
                op.assert_not_called()
                rex.assert_not_called()
                saved.assert_called_once_with({})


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
