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


class BlockStateTest(unittest.TestCase):
    def test_prompt(self):
        self.assertEqual(rr.block_state(proc((1, "fish"))), "prompt")
        self.assertEqual(rr.block_state(proc((1, "-zsh"))), "prompt")

    def test_command_in_shell(self):
        self.assertEqual(rr.block_state(proc((1, "fish"), (2, "nvim"))), "running")
        self.assertEqual(rr.block_state(proc((1, "fish"), (2, "bash"))), "running")

    def test_rex_exec_script(self):
        # rex_exec の端末は sh -c (relay のスクリプト) が子。走っている間は消さない
        self.assertEqual(rr.block_state(proc((1, "sh"))), "running")
        self.assertEqual(rr.block_state(proc((1, "sh"), (2, "grep"))), "running")

    def test_ended(self):
        self.assertEqual(rr.block_state(proc((1, "sh"), last_exit={"exit_code": 0})), "ended")

    def test_pager(self):
        for pager in ("hunk", "less", "more", "most"):
            self.assertEqual(rr.block_state(proc((1, "sh"), (2, pager))), "pager")
            self.assertEqual(rr.block_state(proc((1, "fish"), (2, pager))), "pager")
        self.assertEqual(rr.block_state(proc((1, "hunk"))), "pager")
        self.assertEqual(rr.block_state(proc((1, "sh"), (2, "hunk"), last_exit={"exit_code": 0})), "ended")

    def test_unreadable(self):
        self.assertEqual(rr.block_state(None), "running")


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

        def fake_scan(sid):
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


if __name__ == "__main__":
    unittest.main()
