#!/usr/bin/env python3
"""OCIの案件を、端末やエージェントの生存期間から分離する。Linux専用。"""
import argparse
from contextlib import closing
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import socket
import sqlite3
import stat
import struct
import time

MAX_PACKET = 8192
MAX_REPLY = 65536
KEY = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}")
JOB = re.compile(r"[a-z0-9][a-z0-9_-]{0,47}")
CHECKPOINT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:/@#-]{0,159}")
REVISION = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
ALLOWED = {
    "operator": {"register", "list"},
    "worker": {"list", "claim", "renew", "submit"},
    "verifier": {"list", "verify"},
}
ARGS = {
    "register": ("job", "base", "checkpoint"),
    "list": (),
    "claim": ("job",),
    "renew": ("job", "attempt"),
    "submit": ("job", "attempt", "revision", "checkpoint"),
    "verify": ("job", "attempt", "revision", "event", "result"),
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS job (
    id TEXT PRIMARY KEY, base TEXT NOT NULL, initial_checkpoint TEXT NOT NULL,
    checkpoint TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    attempt INTEGER NOT NULL DEFAULT 0, owner INTEGER, until INTEGER,
    revision TEXT
);
CREATE TABLE IF NOT EXISTS verdict (
    event TEXT PRIMARY KEY, job TEXT NOT NULL, attempt INTEGER NOT NULL,
    revision TEXT NOT NULL, result TEXT NOT NULL
);
"""


class Rejected(ValueError):
    pass


def request_args(request, role):
    if not isinstance(request, dict) or not isinstance(request.get("op"), str):
        raise Rejected("invalid request")
    op = request["op"]
    if op not in ALLOWED.get(role, set()):
        raise Rejected("operation not permitted")
    args = ARGS[op]
    if set(request) != {"op", *args}:
        raise Rejected("unexpected or missing fields")
    for k in args:
        v = request[k]
        if k == "attempt":
            valid = type(v) is int and 1 <= v <= 2**53
        elif k == "checkpoint":
            valid = isinstance(v, str) and CHECKPOINT.fullmatch(v)
        elif k == "result":
            valid = v in ("passed", "failed")
        else:
            pattern = REVISION if k in ("base", "revision") else JOB if k == "job" else KEY
            valid = isinstance(v, str) and pattern.fullmatch(v)
        if not valid:
            raise Rejected("invalid " + k)
    return op


class Ledger:
    def __init__(self, path, ttl):
        self.path = path
        self.ttl = ttl
        if not 1 <= ttl <= 3600:
            raise ValueError("lease duration must be between 1 and 3600 seconds")
        with closing(self.connect()) as db, db:
            db.executescript(SCHEMA)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=2)
        db.row_factory = sqlite3.Row
        return db

    def handle(self, role, uid, request, now):
        op = request_args(request, role)
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if op == "list":
                rows = db.execute("SELECT * FROM job ORDER BY id LIMIT 32").fetchall()
                return {"jobs": [self.view(row, now) for row in rows]}
            job = request["job"]
            row = db.execute("SELECT * FROM job WHERE id=?", (job,)).fetchone()
            if op == "register":
                if row is not None:
                    if (row["base"], row["initial_checkpoint"]) != (
                        request["base"], request["checkpoint"]
                    ):
                        raise Rejected("job already exists")
                    return self.view(row, now)
                if db.execute("SELECT count(*) FROM job").fetchone()[0] >= 32:
                    raise Rejected("pilot job limit")
                db.execute("INSERT INTO job(id,base,initial_checkpoint,checkpoint) VALUES(?,?,?,?)",
                           (job, request["base"], request["checkpoint"], request["checkpoint"]))
            elif row is None:
                raise Rejected("unknown job")
            elif op == "claim":
                expired = row["state"] == "running" and row["until"] <= now
                if row["state"] == "running" and not expired and row["owner"] == uid:
                    return self.view(row, now)
                if row["state"] != "queued" and not expired:
                    raise Rejected("job not claimable")
                db.execute("""UPDATE job SET state='running', attempt=attempt+1,
                           owner=?, until=?, revision=NULL WHERE id=?""",
                           (uid, now+self.ttl, job))
            elif op in ("renew", "submit"):
                if (row["attempt"] != request["attempt"] or row["owner"] != uid
                        or row["state"] != "running" or row["until"] <= now):
                    # After a lost reply, exact resubmission is a read of what
                    # was already accepted, not another transition.
                    if (op == "submit" and row["state"] in ("review", "done")
                            and row["attempt"] == request["attempt"] and row["owner"] == uid
                            and row["revision"] == request["revision"]
                            and row["checkpoint"] == request["checkpoint"]):
                        return self.view(row, now)
                    raise Rejected("lease not held")
                if op == "renew":
                    db.execute("UPDATE job SET until=? WHERE id=?", (now+self.ttl, job))
                else:
                    db.execute("""UPDATE job SET state='review', until=NULL,
                               revision=?, checkpoint=? WHERE id=?""",
                               (request["revision"], request["checkpoint"], job))
            elif op == "verify":
                e = (request["event"], job, request["attempt"], request["revision"],
                     request["result"])
                seen = db.execute("SELECT * FROM verdict WHERE event=?", (e[0],)).fetchone()
                if seen is not None:
                    if tuple(seen) != e:
                        raise Rejected("conflicting replay")
                    return self.view(row, now)
                if (row["state"], row["attempt"], row["revision"]) != ("review", e[2], e[3]):
                    raise Rejected("evidence does not match current candidate")
                db.execute("INSERT INTO verdict VALUES(?,?,?,?,?)", e)
                if e[4] == "passed":
                    db.execute("UPDATE job SET state='done' WHERE id=?", (job,))
                else:
                    db.execute("""UPDATE job SET state='queued', owner=NULL,
                               until=NULL, revision=NULL WHERE id=?""", (job,))
            return self.view(db.execute("SELECT * FROM job WHERE id=?", (job,)).fetchone(),
                             now)

    @staticmethod
    def view(row, now):
        result = dict(row)
        if result["state"] == "running" and result["until"] <= now:
            result["state"] = "expired"
        return result


def role_map(operator, verifier, workers):
    ids = [operator, verifier, *workers]
    if min(ids) < 0 or len(set(ids)) != len(ids):
        raise ValueError("worker, operator and verifier require distinct UIDs")
    return {operator: "operator", verifier: "verifier", **{uid: "worker" for uid in workers}}


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise Rejected("duplicate fields")
    return result


def handle_peer(peer, ledger, roles):
    peer.settimeout(1)
    try:
        uid = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED,
                                                 struct.calcsize("3i")))[1]
        if uid not in roles:
            raise Rejected("peer not permitted")
        data, _, flags, _ = peer.recvmsg(MAX_PACKET)
        if not data or flags & socket.MSG_TRUNC:
            raise Rejected("invalid request size")
        response = {"ok": ledger.handle(roles[uid], uid,
                                       json.loads(data, object_pairs_hook=unique_fields),
                                       int(time.time()))}
    except Rejected as exc:
        response = {"error": str(exc)}
    except (ValueError, RecursionError):
        response = {"error": "invalid JSON"}
    except (sqlite3.Error, OSError):
        response = {"error": "try again"}
    try:
        packet = encode(response)
        peer.sendall(packet if len(packet) <= MAX_REPLY else encode({"error": "response too large"}))
    except OSError:
        pass


def server(args):
    roles = role_map(os.geteuid(), args.verifier_uid, args.worker_uid)
    state = Path(args.state)
    state.mkdir(mode=0o700, exist_ok=True)
    meta = state.lstat()
    if (not stat.S_ISDIR(meta.st_mode) or stat.S_IMODE(meta.st_mode) != 0o700
            or meta.st_uid != os.geteuid()):
        raise ValueError("state must be a private directory owned by the service user")
    endpoint = Path(args.socket)
    ctl = endpoint.parent.lstat()
    if (not stat.S_ISDIR(ctl.st_mode) or ctl.st_uid != os.geteuid() or ctl.st_mode & 0o022):
        raise ValueError("socket directory must be owned by the service user and not writable by peers")
    ledger = Ledger(state / "jobs.sqlite3", args.ttl)
    lock_path = endpoint.with_name(endpoint.name + ".lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if endpoint.exists() or endpoint.is_symlink():
            meta = endpoint.lstat()
            if not stat.S_ISSOCK(meta.st_mode) or meta.st_uid != os.geteuid():
                raise ValueError("refusing to replace foreign socket path")
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as probe:
                probe.settimeout(1)
                try:
                    probe.connect(str(endpoint))
                except ConnectionRefusedError:
                    endpoint.unlink()
                else:
                    raise ValueError("socket is already serving")
        with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
            listener.bind(str(endpoint))
            try:
                os.chown(endpoint, -1, args.socket_gid)
                os.chmod(endpoint, 0o660)
                listener.listen(12)
                while True:
                    peer, _ = listener.accept()
                    with peer:
                        handle_peer(peer, ledger, roles)
            finally:
                endpoint.unlink(missing_ok=True)
    finally:
        os.close(fd)


def client(args):
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as conn:
        conn.settimeout(5)
        conn.connect(args.socket)
        conn.sendall(args.request.encode())
        reply = json.loads(conn.recv(MAX_REPLY))
    print(json.dumps(reply, ensure_ascii=False))
    return 1 if "error" in reply else 0


def terminate(_signum, _frame):
    raise KeyboardInterrupt


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="action", required=True)
    serve = sub.add_parser("serve")
    serve.add_argument("--socket", required=True)
    serve.add_argument("--state", required=True)
    serve.add_argument("--socket-gid", required=True, type=int)
    serve.add_argument("--verifier-uid", required=True, type=int)
    serve.add_argument("--worker-uid", required=True, type=int, action="append")
    serve.add_argument("--ttl", type=int, default=120)
    call = sub.add_parser("request")
    call.add_argument("--socket", required=True)
    call.add_argument("request")
    args = p.parse_args()
    try:
        if args.action == "serve":
            signal.signal(signal.SIGTERM, terminate)
            server(args)
            return 0
        return client(args)
    except (OSError, ValueError) as exc:
        p.exit(1, str(exc) + "\n")
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
