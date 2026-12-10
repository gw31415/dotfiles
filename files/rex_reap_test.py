"""rex-reap.py のペインの分け方と、消すかどうかの決め方のテスト。

python3 files/rex_reap_test.py (Rex が無くても走る)。
"""

import importlib.util
import os
import unittest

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

    def test_change_restarts_the_clock(self):
        rec = {"fp": "a", "since": 100}
        self.assertEqual(rr.decide(["prompt"], "b", rec, 100 + rr.IDLE_LIMIT), (False, {"fp": "b", "since": 100 + rr.IDLE_LIMIT}))

    def test_no_blocks(self):
        self.assertEqual(rr.decide([], "a", None, 0), (False, None))


if __name__ == "__main__":
    unittest.main()
