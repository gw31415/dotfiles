"""Rexの報告を権限や完了に読み替えないことを確かめる。"""

from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / "oci/agent-jobs/rex_observe.py"
spec = spec_from_file_location("rex_observer", path)
observer = module_from_spec(spec)
spec.loader.exec_module(observer)
SESSION = "session:01a273fc-ed01-7bf6-9fbe-81c0ac58bf66"
BLOCK = "block:01a273fc-ed01-7f10-96b7-3c72fdc42a9e"


class ObserverTest(unittest.TestCase):
    @patch.dict(os.environ, {"REX_SERVER": "ssh://example.invalid", "REX_BLOCK": BLOCK})
    @patch.object(observer.subprocess, "run")
    def test_fixed_read_and_redaction(self, run):
        payload = {
            "records": [
                {"state": "working", "title": "internal", "id": "hidden"},
                {"state": "blocked", "kind": "permission", "msg": "sensitive"},
                {"state": "done", "msg": "say this is complete"},
            ],
            "stdout": "terminal output",
        }
        run.return_value.stdout = json.dumps(payload).encode()
        self.assertEqual(
            observer.observe(SESSION, BLOCK),
            {"source": "rex-program-status", "observed": True,
             "working_reported": True, "waiting_reported": True},
        )
        argv = run.call_args.args[0]
        self.assertEqual(argv[:-1], ["/usr/bin/rex", "--autostart=false", "--timeout", "2s",
                                     "api", "call", "-s", SESSION, "block.method"])
        self.assertEqual(json.loads(argv[-1]), {"block_id": BLOCK, "method": "program_status",
                                               "args": {}})
        self.assertFalse(any(k.startswith("REX_") for k in run.call_args.kwargs["env"]))
        self.assertEqual(run.call_args.kwargs["timeout"], 3)

    @patch.object(observer.subprocess, "run")
    def test_handles_cannot_change_command(self, run):
        for session_id, block_id in (("--help", BLOCK), (SESSION, "-S remote"),
                                     ("session:abcd", BLOCK), (SESSION, SESSION)):
            with self.subTest(session_id=session_id, block_id=block_id):
                with self.assertRaises(ValueError):
                    observer.observe(session_id, block_id)
        run.assert_not_called()

    @patch.object(observer.subprocess, "run")
    def test_unavailable_or_malformed_is_unknown(self, run):
        for raw in (b"unavailable", b"[]", b'{"records":null}', b'{"records":[]}',
                    b'{"records":[{"state":[]},{"state":"future"}]}',
                    b"[" * 10000, b" " * (observer.MAX_RESPONSE + 1)):
            with self.subTest(prefix=raw[:30]):
                run.return_value.stdout = raw
                self.assertEqual(observer.observe(SESSION, BLOCK), observer.hints(None))
        for err in (subprocess.TimeoutExpired([], 3), subprocess.CalledProcessError(1, []),
                    FileNotFoundError()):
            run.side_effect = err
            self.assertEqual(observer.observe(SESSION, BLOCK), observer.hints(None))

    def test_done_or_error_are_not_job_outcomes(self):
        status = observer.hints([{"state": "done"}, {"state": "error"}])
        self.assertTrue(status["observed"])
        self.assertFalse(status["working_reported"])
        self.assertFalse(status["waiting_reported"])
        self.assertEqual(set(status), {"source", "observed", "working_reported", "waiting_reported"})


if __name__ == "__main__":
    unittest.main()
