#!/usr/bin/env python3
"""Rex で作業が走っている間だけ、dopa で Mac のスリープを止める。

gw31415/herdr-dopa-monitor の Rex 版。Rex にはプラグインの仕組みが無いので、launchd の常駐
(config.macos.toml の rex-dopa-monitor) として動かす。

作業中とみなすのは次のどちらか。
- Rex の端末のどれかが Program Status Protocol (OSC 7501) で "working" を報告している。Claude Code
  など対応したエージェントが報告する (blocked=返事待ち・idle・done は作業中でない)。Claude Code は
  自分でも caffeinate するので重複するが、ほかのエージェントのために見る。
- claude.ai の rex_exec が作るセッション (ラベル claude- か、古い既定の mcp-) がある (= 外からのコマンドが
  走っている)。reach スキルの決まりで、Claude が rex_exec や rex new で作るセッションは claude- で始まる。
  呼び出しと呼び出しの間 (クラウド側が考えている間) に寝ないよう、最後のセッションが消えてから
  LINGER_SECONDS 秒は持ち続ける。
- 作業中は dopa の control socket に接続して session.acquire し、終わったら session.release して切る。
  dopa のセッションは接続に紐づくので、この常駐が死ねば dopa 側で外れる。
- `rex events --all --json` で追い、取りこぼしに備えて 2 分ごとに API で全体を読み直す。読み直しは鍵を
  握ったまま行う (読んでいる間に来た新しい working を、読み始めより古い一覧で消さないため)。
- dopa を持っている間、作業中と数えている記録の id を ACK_FILE に書く (1 行目は自分の pid)。tailnet-relay の
  rex_exec は、自分の記録の id がここに載るのを見てからコマンドを走らせる。dopa を持っていなければ id は書かない。
  証明と前提は config/tailnet-relay/proof/。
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
REMOTE_LABEL_PREFIX = ("claude-", "mcp-")
LINGER_SECONDS = 300
RECONCILE_SECONDS = 120
VERSION = "0.4.0"
ACK_FILE = os.path.expanduser("~/Library/Caches/rex-dopa-monitor/working")


def log(*args):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *args, flush=True)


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
            self.session_id = self._request("session.acquire", {"options": {"keepDisplayOn": False}})["sessionId"]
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


def rex_api(method, args, session=None):
    cmd = [REX, "api", "call"] + (["-s", session] if session else []) + [method, json.dumps(args)]
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    if out.returncode != 0:
        raise RuntimeError(f"{method}: {out.stderr.strip()[:200]}")
    return json.loads(out.stdout)


class Monitor:
    def __init__(self):
        self.lock = threading.Lock()
        self.remote = set()  # rex_exec のセッション
        self.status = {}  # (session_id, block_id, record_id) -> OSC 7501 の state
        self.last_remote = 0.0
        self.dopa = Dopa()

    def agents_working(self):
        return any(s == "working" for s in self.status.values())

    def apply(self):
        now = time.monotonic()
        if self.remote:
            self.last_remote = now
        want = self.agents_working() or bool(self.remote) or now - self.last_remote < LINGER_SECONDS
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
        self.write_ack()

    def write_ack(self):
        ids = sorted({k[2] for k, s in self.status.items() if s == "working" and k[2]}) if self.dopa.held else []
        try:
            write_ack(ids)
        except OSError as e:
            log("ack write failed:", e)

    def describe(self):
        busy = sorted({k[1][-6:] for k, s in self.status.items() if s == "working"})
        return f"(agents={busy} remote={len(self.remote)})"

    def reconcile(self):
        with self.lock:
            self._reconcile()

    def _reconcile(self):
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
        self.status, self.remote = status, remote
        self.apply()

    def drop(self, pred):
        self.status = {k: v for k, v in self.status.items() if not pred(k)}

    def on_event(self, ev):
        t, p = ev.get("type"), ev.get("payload", {})
        with self.lock:
            if t == "session_created":
                s = p.get("session", {})
                if not (s.get("label") or "").startswith(REMOTE_LABEL_PREFIX):
                    return
                self.remote.add(s["session_id"])
            elif t == "session_destroyed":
                sid = p.get("session_id")
                self.remote.discard(sid)
                self.drop(lambda k: k[0] == sid)
            elif t == "session_event":
                sid, e = p.get("session_id"), p.get("event", {})
                et, ep = e.get("type"), e.get("payload", {})
                bid = ep.get("block_id")
                if et == "block_closed":
                    self.drop(lambda k: k[1] == bid)
                elif et == "block_event":
                    name, bp = ep.get("name"), ep.get("payload", {})
                    if name == "program_status_changed":
                        self.status[(sid, bid, bp.get("id", ""))] = bp.get("record", {}).get("state", "idle")
                    elif name == "program_status_removed":
                        for rid in bp.get("ids", []):
                            self.status.pop((sid, bid, rid), None)
                    elif name == "child_exited":
                        self.drop(lambda k: k[1] == bid)
                    else:
                        return
                else:
                    return
            else:
                return
            self.apply()

    def tick(self):
        with self.lock:
            self.apply()


def write_ack(ids):
    os.makedirs(os.path.dirname(ACK_FILE), exist_ok=True)
    tmp = ACK_FILE + ".tmp"
    with open(tmp, "w") as f:
        f.write(f"pid {os.getpid()}\n" + "".join(i + "\n" for i in ids))
    os.replace(tmp, ACK_FILE)


def timer_loop(mon):
    n = 0
    while True:
        time.sleep(30)
        n += 1
        try:
            if n * 30 % RECONCILE_SECONDS == 0:
                mon.reconcile()
            else:
                mon.tick()  # LINGER が切れたら外す
        except Exception as e:
            log("reconcile failed:", e)


def main():
    write_ack([])  # 前の常駐が書いたものを消す
    mon = Monitor()
    events = subprocess.Popen([REX, "events", "--all", "--json"], stdout=subprocess.PIPE, text=True)
    mon.reconcile()  # events を開いてから読むので、その間の出入りは取りこぼさない
    log("started", mon.describe())
    threading.Thread(target=timer_loop, args=(mon,), daemon=True).start()
    for line in events.stdout:
        try:
            mon.on_event(json.loads(line))
        except ValueError:
            continue
    with mon.lock:  # Rex サーバーが止まった。launchd が起こし直す。
        mon.dopa.release()
        write_ack([])
    log("rex events ended; exiting")
    sys.exit(1)


if __name__ == "__main__":
    main()
