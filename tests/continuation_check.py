"""Exercise the actual offline continuation-check entry point."""

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


CLI = Path(__file__).resolve().parents[1] / "claude" / "continuation-check.py"
PRIVATE = "synthetic-private-receipt"


class ContinuationCheck(unittest.TestCase):
    def setUp(self):
        now = datetime.now(timezone.utc)
        self.future = (now + timedelta(hours=2)).isoformat()
        self.past = (now - timedelta(minutes=10)).isoformat()
        self.common = {"id": "check-demo", "owner": "test coordinator",
                       "checkpoint": "synthetic revision", "next": "Read the output"}
        self.trigger = {"kind": "event", "receipt": PRIVATE, "event": "CI finished",
                        "check_by": self.future}

    def running(self):
        return dict(self.common, state="running", run_ref=PRIVATE, observed_at=self.past,
                    trigger=self.trigger.copy())

    def run_check(self, lanes=(), *, data=None, argument="-", previous=None):
        if data is None:
            data = json.dumps({"schema": 1, "lanes": lanes}).encode()
        args = [sys.executable, "-I", str(CLI)]
        if previous is not None:
            args.extend(("--previous", str(previous)))
        result = subprocess.run(
            [*args, str(argument)], input=data, capture_output=True,
            text=False, timeout=3, check=False,
        )
        logs = (result.stdout + result.stderr).decode("utf-8")
        self.assertNotIn(PRIVATE, logs)
        return result.returncode, logs

    def assert_rejected(self, lane, contains):
        code, logs = self.run_check([lane])
        self.assertEqual(code, 1, logs)
        self.assertIn(contains, logs)

    def test_distinguishes_running_waiting_blocked_and_terminal(self):
        waiting = dict(self.common, id="queued-demo", state="waiting",
                       trigger={"kind": "once", "receipt": PRIVATE, "check_by": self.future})
        blocked = dict(self.common, id="blocked-demo", state="blocked", reason="Missing access",
                       resume_when="Access is restored", report_ref=PRIVATE)
        done = dict(id="finished-demo", state="done", outcome="Verified", outcome_ref=PRIVATE)
        cancelled = dict(id="cancelled-demo", state="cancelled", outcome="Stopped",
                         outcome_ref=PRIVATE)
        code, logs = self.run_check([self.running(), waiting, blocked, done, cancelled])
        self.assertEqual(code, 0, logs)
        self.assertIn("5 件", logs)
        self.assertIn("実行先は未照合", logs)

    def test_accepts_regular_file_without_modifying_it(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / f"{PRIVATE}.json"
            original = json.dumps({"schema": 1, "lanes": [self.running()]}).encode()
            path.write_bytes(original)
            code, logs = self.run_check(data=b"", argument=path)
            self.assertEqual(code, 0, logs)
            self.assertEqual(path.read_bytes(), original)

    def compare(self, previous_lanes, current_lanes, *, previous_data=None):
        with tempfile.TemporaryDirectory() as root:
            previous = Path(root) / f"{PRIVATE}.json"
            if previous_data is None:
                previous_data = json.dumps({"schema": 1, "lanes": previous_lanes}).encode()
            previous.write_bytes(previous_data)
            result = self.run_check(current_lanes, previous=previous)
            self.assertEqual(previous.read_bytes(), previous_data)
            return result

    def test_four_valid_lanes_cannot_replace_five_previous_lanes(self):
        previous = [dict(self.running(), id=f"synthetic-lane-{i}") for i in range(5)]
        current = [*previous[:2], *previous[3:]]
        code, logs = self.run_check(current)
        self.assertEqual(code, 0, logs)
        code, logs = self.compare(previous, current)
        self.assertEqual(code, 1, logs)
        self.assertIn("前回 $.lanes[2]", logs)
        self.assertNotIn(previous[2]["id"], logs)

    def test_expired_baseline_allows_verified_terminal_transition_and_new_id(self):
        previous = dict(self.running(), trigger=dict(self.trigger, check_by=self.past))
        terminal = dict(id=previous["id"], state="done", outcome="Verified",
                        outcome_ref=PRIVATE)
        new = dict(self.running(), id="new-synthetic-lane")
        code, logs = self.compare([previous], [new, terminal])
        self.assertEqual(code, 0, logs)
        self.assertIn("2 件", logs)
        code, logs = self.compare([previous], [previous, new])
        self.assertEqual(code, 1, logs)
        self.assertIn("期限が過ぎている", logs)

    def test_previous_terminal_lane_cannot_be_dropped_or_made_active(self):
        running = self.running()
        terminal = dict(id=running["id"], state="cancelled", outcome="Stopped",
                        outcome_ref=PRIVATE)
        new = dict(running, id="new-synthetic-lane")
        for current, expected in (([new], "今回の宣言に引き継がれていない"),
                                  ([running, new], "終端の記録を残し")):
            with self.subTest(expected=expected):
                code, logs = self.compare([terminal], current)
                self.assertEqual(code, 1, logs)
                self.assertIn(f"前回 $.lanes[0]: {expected}", logs)

    def test_invalid_previous_input_is_not_an_empty_baseline(self):
        running = self.running()
        for previous_data in (b"{broken", b'{"schema":1,"lanes":[]}'):
            with self.subTest(previous_data=previous_data):
                code, logs = self.compare([], [running], previous_data=previous_data)
                self.assertEqual(code, 1, logs)
                self.assertIn("前回 ", logs)
        code, logs = self.compare([running, running], [running])
        self.assertEqual(code, 1, logs)
        self.assertIn("前回 $.lanes[1].id", logs)
        with tempfile.TemporaryDirectory() as root:
            absent = Path(root) / f"{PRIVATE}.json"
            code, logs = self.run_check([running], previous=absent)
            self.assertEqual(code, 1, logs)
            self.assertIn("前回 ", logs)

    def test_rejects_missing_run_or_owner_or_next_step(self):
        for key in ("run_ref", "owner", "checkpoint", "next"):
            with self.subTest(key=key):
                lane = self.running()
                del lane[key]
                self.assert_rejected(lane, key)

    def test_rejects_invisible_only_required_text(self):
        for blank in ("\u200b", "\u0000", "\ud800", "\u034f", "\ufe0f",
                      "\u115f\u1160", "\u3164\uffa0", "\u2800", " \t\n\u3000"):
            with self.subTest(blank=ascii(blank)):
                self.assert_rejected(dict(self.running(), owner=blank), ".owner")

    def test_accepts_japanese_and_emoji_with_combining_or_formatting_characters(self):
        lane = dict(self.running(), owner="\tか\u3099\n", checkpoint="👩\u200d💻")
        code, logs = self.run_check([lane])
        self.assertEqual(code, 0, logs)

    def test_rejects_waiting_without_a_real_trigger_record(self):
        for trigger in ({}, {"kind": "once", "check_by": self.future},
                        {"kind": "event", "receipt": PRIVATE, "check_by": self.future}):
            with self.subTest(trigger=trigger):
                self.assert_rejected(dict(self.common, state="waiting", trigger=trigger),
                                     "$.lanes[0].trigger")

    def test_expired_event_or_one_shot_is_not_a_continuation(self):
        for kind in ("event", "once"):
            with self.subTest(kind=kind):
                trigger = dict(self.trigger, kind=kind, check_by=self.past)
                if kind == "once":
                    del trigger["event"]
                self.assert_rejected(dict(self.common, state="waiting", trigger=trigger),
                                     "期限が過ぎている")

    def test_cannot_claim_future_or_timezone_free_start(self):
        for stamp in (self.future, self.past.split("+")[0]):
            with self.subTest(stamp=stamp):
                self.assert_rejected(dict(self.running(), observed_at=stamp), ".observed_at")

    def test_blocked_and_terminal_require_their_own_evidence(self):
        self.assert_rejected(dict(self.common, state="blocked", reason="Missing access",
                                  resume_when="Access is restored"), "report_ref")
        for state in ("done", "cancelled"):
            with self.subTest(state=state):
                self.assert_rejected({"id": "finished-demo", "state": state,
                                      "outcome": "No further work"}, "outcome_ref")

    def test_rejects_duplicates_and_never_prints_unknown_keys(self):
        lane = self.running()
        code, logs = self.run_check([lane, lane])
        self.assertEqual(code, 1)
        self.assertIn("$.lanes[1].id", logs)
        self.assert_rejected(dict(lane, **{PRIVATE: PRIVATE}), "未定義の項目")
        code, logs = self.run_check(data=b'{"schema":1,"schema":1,"lanes":[]}')
        self.assertEqual(code, 1)
        self.assertIn("キーが重複", logs)

    def test_does_not_treat_malformed_or_empty_declarations_as_success(self):
        for data in (b"", b"{broken", b"\xff", b"[" * 2000, b"null", b'{"schema":NaN}',
                     b'{"schema":true,"lanes":[]}', b'{"schema":1,"lanes":[]}',
                     b" " * (256 * 1024 + 1)):
            with self.subTest(data=data[:18]):
                code, logs = self.run_check(data=data)
                self.assertEqual(code, 1, logs)
                self.assertNotIn("Traceback", logs)

    def test_bounds_number_of_diagnostics(self):
        code, logs = self.run_check([None] * 257)
        self.assertEqual(code, 1)
        self.assertIn("$.lanes:", logs)
        self.assertNotIn("$.lanes[", logs)

    def test_rejects_a_fifo_without_waiting_or_printing_its_path(self):
        with tempfile.TemporaryDirectory() as root:
            pipe = Path(root) / PRIVATE
            os.mkfifo(pipe)
            code, logs = self.run_check(argument=pipe)
            self.assertEqual(code, 1, logs)
            self.assertIn("通常ファイル", logs)


if __name__ == "__main__":
    unittest.main()
