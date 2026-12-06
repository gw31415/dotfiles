#!/usr/bin/env python3
"""Rex の端末でエージェントが作業している間だけ、dopa で Mac のスリープを止める。

gw31415/herdr-dopa-monitor の Rex 版。Rex にはプラグインの仕組みが無いので、launchd の常駐
(config.macos.toml の rex-dopa-monitor) として動かす。

- 作業中の判定: Rex の Program Status Protocol (OSC 7501)。Claude Code などが端末に報告する
  状態のうち、どれか 1 つでも "working" なら作業中。blocked (返事待ち)・idle・done は作業中でない。
- claude.ai の rex_exec が作るセッション (ラベル mcp-) が残っている間 (コマンドが走っている間) も作業中。
- 作業中になったら dopa の control socket に接続して session.acquire し、作業が無くなったら
  session.release して切る。dopa のセッションは接続に紐づくので、この常駐が死ねば dopa 側で外れる。
- 状態は `rex events --all --json` で追い、取りこぼしに備えて 2 分ごとに API で全体を読み直す。
"""

import json
import os
import socket
import subprocess
import sys
import threading
import time
import uuid

REX = os.path.expanduser(
    "~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current"
    "/Rex Server.app/Contents/MacOS/rex"
)
DOPA_SOCK = os.environ.get("DOPA_SOCK", "/var/run/dopa/control.sock")
KEEP_DISPLAY_ON = os.environ.get("REX_DOPA_KEEP_DISPLAY_ON") == "1"
RECONCILE_SECONDS = 120
REMOTE_LABEL_PREFIX = "mcp-"
VERSION = "0.1.0"


def log(*args):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *args, flush=True)


def rex_api(method, args, session=None):
    cmd = [REX, "api", "call"]
    if session:
        cmd += ["-s", session]
    cmd += [method, json.dumps(args)]
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    if out.returncode != 0:
        raise RuntimeError(f"{method}: {out.stderr.strip()[:200]}")
    return json.loads(out.stdout)


class Dopa:
    """dopa の control socket (改行区切りの JSON、API v1)。接続している間だけセッションが有効。"""

    def __init__(self):
        self.sock = None
        self.buf = b""
        self.session_id = None

    def _request(self, method, params):
        self.sock.sendall(
            json.dumps({"id": f"rdm-{uuid.uuid4()}", "method": method, "params": params}).encode() + b"\n"
        )
        while b"\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("dopa closed the connection")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        resp = json.loads(line)
        if "error" in resp:
            raise RuntimeError(f"dopa {method}: {resp['error']}")
        return resp["result"]

    @property
    def held(self):
        return self.session_id is not None

    def acquire(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(10)
        try:
            self.sock.connect(DOPA_SOCK)
            self._request(
                "hello", {"apiVersion": 1, "client": {"name": "rex-dopa-monitor", "version": VERSION}}
            )
            result = self._request("session.acquire", {"options": {"keepDisplayOn": KEEP_DISPLAY_ON}})
            self.session_id = result["sessionId"]
        except Exception:
            self.close()
            raise

    def release(self):
        if self.session_id:
            try:
                self._request("session.release", {"sessionId": self.session_id})
            except Exception as e:
                log("release failed (closing the connection releases it):", e)
        self.close()

    def close(self):
        if self.sock:
            self.sock.close()
        self.sock = None
        self.buf = b""
        self.session_id = None


class Monitor:
    def __init__(self):
        self.lock = threading.Lock()
        self.status = {}  # (session_id, block_id, record_id) -> state
        self.remote_sessions = set()  # rex_exec のセッション
        self.dopa = Dopa()

    def working(self):
        return bool(self.remote_sessions) or any(s == "working" for s in self.status.values())

    def apply(self):
        want = self.working()
        if want and not self.dopa.held:
            try:
                self.dopa.acquire()
                log("working: acquired dopa session", self.dopa.session_id, self.describe())
            except Exception as e:
                log("acquire failed:", e)
        elif not want and self.dopa.held:
            sid = self.dopa.session_id
            self.dopa.release()
            log("idle: released dopa session", sid)

    def describe(self):
        busy = sorted({k[1][-6:] for k, s in self.status.items() if s == "working"})
        return f"(blocks={busy} remote={len(self.remote_sessions)})"

    def reconcile(self):
        status, remote = {}, set()
        for sess in rex_api("session.list", {})["sessions"]:
            sid = sess["session_id"]
            if (sess.get("label") or "").startswith(REMOTE_LABEL_PREFIX):
                remote.add(sid)
            try:
                blocks = rex_api("session.list_blocks", {}, session=sid)["blocks"]
            except Exception as e:
                log("list_blocks failed:", e)
                continue
            for b in blocks:
                bid = b["block_id"]
                try:
                    recs = rex_api(
                        "block.method", {"block_id": bid, "method": "program_status", "args": {}}, session=sid
                    )["records"]
                except Exception:
                    continue  # 端末でない block
                for r in recs:
                    status[(sid, bid, r.get("id", ""))] = r.get("state", "idle")
        with self.lock:
            self.status, self.remote_sessions = status, remote
            self.apply()

    def on_event(self, ev):
        t = ev.get("type")
        p = ev.get("payload", {})
        with self.lock:
            if t == "session_created":
                s = p.get("session", {})
                if (s.get("label") or "").startswith(REMOTE_LABEL_PREFIX):
                    self.remote_sessions.add(s["session_id"])
            elif t == "session_destroyed":
                sid = p.get("session_id")
                self.remote_sessions.discard(sid)
                self.status = {k: v for k, v in self.status.items() if k[0] != sid}
            elif t == "session_event":
                sid = p.get("session_id")
                e = p.get("event", {})
                et, ep = e.get("type"), e.get("payload", {})
                if et == "block_closed":
                    bid = ep.get("block_id")
                    self.status = {k: v for k, v in self.status.items() if k[1] != bid}
                elif et == "block_event":
                    bid, name, bp = ep.get("block_id"), ep.get("name"), ep.get("payload", {})
                    if name == "program_status_changed":
                        self.status[(sid, bid, bp.get("id", ""))] = bp.get("record", {}).get("state", "idle")
                    elif name == "program_status_removed":
                        for rid in bp.get("ids", []):
                            self.status.pop((sid, bid, rid), None)
                    elif name == "child_exited":
                        self.status = {k: v for k, v in self.status.items() if k[1] != bid}
                    else:
                        return
                else:
                    return
            else:
                return
            self.apply()


def reconcile_loop(mon):
    while True:
        time.sleep(RECONCILE_SECONDS)
        try:
            mon.reconcile()
        except Exception as e:
            log("reconcile failed:", e)


def main():
    mon = Monitor()
    events = subprocess.Popen([REX, "events", "--all", "--json"], stdout=subprocess.PIPE, text=True)
    mon.reconcile()  # events を開いてから読むので、その間の変化は取りこぼさない
    log("started", mon.describe())
    threading.Thread(target=reconcile_loop, args=(mon,), daemon=True).start()
    for line in events.stdout:
        try:
            mon.on_event(json.loads(line))
        except ValueError:
            continue
    # Rex サーバーが止まった。launchd が起こし直す。
    with mon.lock:
        mon.dopa.release()
    log("rex events ended; exiting")
    sys.exit(1)


if __name__ == "__main__":
    main()
