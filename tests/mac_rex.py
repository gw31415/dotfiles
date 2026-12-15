"""Exercise the supported OCI wake entry point without contacting a machine."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "files" / "mac-rex"
FAKE = """#!/bin/sh
case "${0##*/}" in
    timeout)
        shift 2; exec "$@" ;;
    sleep)
        ;; # No real sleeps in the fixture.
    ssh)
        printf 'wake\n' >> "$FIXTURE/log"
        case "$MODE" in
            ssh-error) exit 1 ;;
            no-receipt) printf 'different text\n'; exit 0 ;;
        esac
        touch "$FIXTURE/sent"
        printf 'wake-mac: sent\n' ;;
    rex)
        test "$1 $2 $3" = '-S mac --autostart=false' || exit 99
        if [ "$4" = whoami ]; then
            printf 'probe\n' >> "$FIXTURE/log"
            [ "$MODE" = healthy ] ||
                { [ "$MODE" != never ] && [ -f "$FIXTURE/sent" ]; }
        else
            shift 3
            printf 'run:%s\n' "$@" >> "$FIXTURE/log"
            exit 7
        fi ;;
esac
"""


class MacRexTests(unittest.TestCase):
    def invoke(self, mode, *args):
        with tempfile.TemporaryDirectory() as path:
            dummy = Path(path) / "fake"
            dummy.write_text(FAKE)
            dummy.chmod(0o755)
            for name in ("timeout", "sleep", "rex", "ssh"):
                (Path(path) / name).symlink_to(dummy)
            result = subprocess.run(
                [SCRIPT, *args],
                env={**os.environ, "PATH": path + ":/usr/bin:/bin", "MODE": mode, "FIXTURE": path},
                capture_output=True,
                text=True,
                timeout=5,
            )
            return result, (Path(path) / "log").read_text().splitlines()

    def test_healthy_and_requested_exit_code(self):
        result, trace = self.invoke("healthy", "run", "two words")
        self.assertEqual(result.returncode, 7)
        self.assertEqual(trace, ["probe", "run:run", "run:two words"])

    def test_cold(self):
        result, trace = self.invoke("cold", "run")
        self.assertEqual(result.returncode, 7)
        self.assertEqual(trace, ["probe", "wake", "probe", "run:run"])

    def test_send_failure_or_missing_ack(self):
        for mode in ("ssh-error", "no-receipt"):
            with self.subTest(mode=mode):
                result, trace = self.invoke(mode, "run")
                self.assertEqual(result.returncode, 1)
                self.assertEqual(trace, ["probe", "wake"])

    def test_wake_only_never_contacts_rex(self):
        for mode, code in (("never", 0), ("no-receipt", 1), ("ssh-error", 1)):
            with self.subTest(mode=mode):
                result, trace = self.invoke(mode, "--wake-only")
                self.assertEqual(trace, ["wake"])
                self.assertEqual(result.returncode, code)

    def test_unreachable(self):
        result, trace = self.invoke("never", "run")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(trace, ["probe", "wake", "probe", "probe", "probe"])

    def test_display_checks_transport_not_screen(self):
        result, trace = self.invoke("healthy", "--display")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(trace, ["wake", "probe"])
        self.assertIn("display readiness not verified", result.stdout)


if __name__ == "__main__":
    unittest.main()
