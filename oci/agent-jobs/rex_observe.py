#!/usr/bin/env python3
"""Read advisory Rex activity for one runner-owned local pane, never job truth."""

import argparse
import json
import os
import re
import subprocess

UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
STATES = {"idle", "working", "blocked", "done", "error"}
MAX_RESPONSE = 2 * 1024 * 1024
MAX_RECORDS = 256


def hints(records):
    result = {
        "source": "rex-program-status",
        "observed": False,
        "working_reported": False,
        "waiting_reported": False,
    }
    if not isinstance(records, list) or len(records) > MAX_RECORDS:
        return result
    for record in records:
        state = record.get("state") if isinstance(record, dict) else None
        if isinstance(state, str) and state in STATES:
            result["observed"] = True
            result["working_reported"] |= state == "working"
            result["waiting_reported"] |= state == "blocked"
    return result


def observe(session_id, block_id):
    """Use only IDs recorded by the runner; possession of an ID is not authorization."""
    if not re.fullmatch("session:" + UUID, session_id) or not re.fullmatch(
        "block:" + UUID, block_id
    ):
        raise ValueError("expected full Rex session and block IDs")

    # 個人サーバーへの既定接続のみ。呼び出し元のペインやリモートを継承しない。
    env = {key: value for key, value in os.environ.items() if not key.startswith("REX_")}
    args = json.dumps({"block_id": block_id, "method": "program_status", "args": {}})
    try:
        run = subprocess.run(
            [
                "/usr/bin/rex", "--autostart=false", "--timeout", "2s",
                "api", "call", "-s", session_id, "block.method", args,
            ],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=3,
            check=True,
        )
        if len(run.stdout) <= MAX_RESPONSE:
            response = json.loads(run.stdout)
            if isinstance(response, dict):
                return hints(response.get("records"))
    except (OSError, subprocess.SubprocessError, ValueError, RecursionError):
        pass
    return hints(None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session_id")
    parser.add_argument("block_id")
    args = parser.parse_args()
    try:
        result = observe(args.session_id, args.block_id)
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
