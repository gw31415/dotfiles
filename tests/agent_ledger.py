#!/usr/bin/env python3
"""Run with python3 tests/agent_ledger.py."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import importlib.util
import json
import os
import socket
import subprocess
import sys
import time
import tempfile
from threading import Barrier, Thread
import unittest

SPEC = importlib.util.spec_from_file_location(
    "ledger", Path(__file__).resolve().parents[1] / "oci/agent-jobs/ledger.py"
)
ledger = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ledger)
BASE, CANDIDATE, OTHER = ("a"*40, "b"*40, "c"*40)


class Jobs(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = Path(root.name) / "state.sqlite"
        self.db = ledger.Ledger(self.path, 10)
        self.act("operator", 100, "register", base=BASE, checkpoint="baseline")

    def act(self, role, uid, op, now=1000, **args):
        return self.db.handle(role, uid, {"op": op, "job": "pilot", **args}, now)

    def submit(self, uid, attempt, now=1000):
        return self.act("worker", uid, "submit", now, attempt=attempt,
                        revision=CANDIDATE, checkpoint="candidate")

    def verify(self, event="ci-1", result="passed", revision=CANDIDATE, attempt=1):
        return self.act("verifier", 200, "verify", attempt=attempt, revision=revision,
                        event=event, result=result)

    def test_one_worker_gets_lease_and_expired_worker_cannot_submit(self):
        start = Barrier(2)

        def run(uid):
            start.wait()
            try:
                return self.act("worker", uid, "claim")["owner"]
            except ledger.Rejected:
                return None

        with ThreadPoolExecutor(max_workers=2) as pool:
            got = list(pool.map(run, (301, 302)))
        self.assertEqual(sum(x is not None for x in got), 1)
        winner = next(x for x in got if x)
        second = 301 if winner == 302 else 302
        self.db = ledger.Ledger(self.path, 10)
        self.assertEqual(self.act("worker", second, "claim", 1010)["attempt"], 2)
        with self.assertRaisesRegex(ledger.Rejected, "lease not held"):
            self.submit(winner, 1, 1010)
        self.assertEqual(self.submit(second, 2, 1010)["state"], "review")

    def test_decision_requires_independent_exact_evidence_and_retry_is_read_only(self):
        self.act("worker", 301, "claim")
        self.submit(301, 1)
        with self.assertRaisesRegex(ledger.Rejected, "operation not permitted"):
            self.act("worker", 301, "verify", event="fake", attempt=1,
                     revision=CANDIDATE, result="passed")
        with self.assertRaisesRegex(ledger.Rejected, "does not match"):
            self.verify(revision=OTHER)
        self.assertEqual(self.verify()["state"], "done")
        self.assertEqual(self.verify()["state"], "done")
        self.assertEqual(self.submit(301, 1)["state"], "done")
        with self.assertRaisesRegex(ledger.Rejected, "conflicting replay"):
            self.verify(result="failed")

    def test_failed_check_requeues_and_stale_event_cannot_decide_new_attempt(self):
        self.act("worker", 301, "claim")
        self.submit(301, 1)
        self.assertEqual(self.verify(result="failed")["state"], "queued")
        self.act("worker", 302, "claim")
        self.submit(302, 2)
        self.assertEqual(self.verify(result="failed")["attempt"], 2)
        with self.assertRaisesRegex(ledger.Rejected, "does not match"):
            self.verify(event="old-result-2")
        self.assertEqual(self.verify(event="ci-2", attempt=2)["state"], "done")

    def test_renew_and_duplicate_claim_keep_same_attempt(self):
        claim = self.act("worker", 301, "claim")
        self.assertEqual(self.act("worker", 301, "claim", 1002), claim)
        self.assertEqual(self.act("worker", 301, "renew", 1008, attempt=1)["until"], 1018)
        with self.assertRaisesRegex(ledger.Rejected, "not claimable"):
            self.act("worker", 302, "claim", 1010)

    def test_peer_uid_not_json_fields_controls_permission(self):
        uid = os.geteuid()

        def call(packet, roles):
            a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            with a, b:
                handler = Thread(target=ledger.handle_peer, args=(b, self.db, roles))
                handler.start()
                a.sendall(packet)
                result = json.loads(a.recv(ledger.MAX_PACKET))
                handler.join(2)
                return result

        self.assertEqual(call(b'{"op":"list"}', {})["error"], "peer not permitted")
        self.assertEqual(call(b'{"op":"list","role":"operator"}', {uid:"worker"})["error"],
                         "unexpected or missing fields")
        self.assertEqual(call(b'{"op":"verify"}', {uid:"worker"})["error"],
                         "operation not permitted")
        self.assertEqual(call(b'{"op":"list","op":"verify"}', {uid:"worker"})["error"],
                         "duplicate fields")
        self.assertEqual(call(b"x"*9000, {uid:"worker"})["error"], "invalid request size")
        self.assertEqual(call(b'{"op":"list"}', {uid:"worker"})["ok"]["jobs"][0]["id"], "pilot")

    def test_registration_replay_uses_original_metadata(self):
        self.act("worker", 301, "claim")
        self.submit(301, 1)
        self.assertEqual(
            self.act("operator", 100, "register", base=BASE, checkpoint="baseline")["state"],
            "review",
        )

    def test_cli_recovers_after_abrupt_server_exit(self):
        with tempfile.TemporaryDirectory() as d:
            endpoint = str(Path(d) / "agent.sock")
            tool = [sys.executable, str(SPEC.origin)]
            command = tool + [
                "serve", "--socket", endpoint, "--state", d+"/private",
                "--socket-gid", str(os.getegid()), "--verifier-uid", str(os.geteuid()+10000),
                "--worker-uid", str(os.geteuid()+10001),
            ]

            def call(request):
                return subprocess.run(
                    tool + ["request", "--socket", endpoint, json.dumps(request)],
                    capture_output=True, text=True, timeout=3,
                )

            def ready(proc):
                for _ in range(50):
                    attempt = call({"op":"list"})
                    if attempt.returncode == 0:
                        return json.loads(attempt.stdout)
                    if proc.poll() is not None:
                        break
                    time.sleep(0.02)
                self.fail("service did not become ready")

            proc = subprocess.Popen(command)
            try:
                ready(proc)
                self.assertEqual(call({"op":"register", "job":"restart", "base":BASE,
                                       "checkpoint":"baseline"}).returncode, 0)
                proc.kill()
                proc.wait(timeout=3)
                self.assertTrue(Path(endpoint).exists())
                proc = subprocess.Popen(command)
                self.assertEqual(ready(proc)["ok"]["jobs"][0]["id"], "restart")
                duplicate = subprocess.run(command, capture_output=True, timeout=3)
                self.assertNotEqual(duplicate.returncode, 0)
                self.assertEqual(call({"op":"list"}).returncode, 0)
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=3)
            self.assertFalse(Path(endpoint).exists())

    def test_roles_cannot_share_uid(self):
        with self.assertRaises(ValueError):
            ledger.role_map(1, 2, [2, 3])
        with self.assertRaises(ValueError):
            ledger.role_map(1, 1, [2, 3])


if __name__ == "__main__":
    raise SystemExit(unittest.main())
