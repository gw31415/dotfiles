#!/usr/bin/env python3
"""claude.ai などから tailnet 経由で Rex にコマンドを走らせている間だけ、dopa で Mac のスリープを止める。

gw31415/herdr-dopa-monitor の Rex 版。Rex にはプラグインの仕組みが無いので、launchd の常駐
(config.macos.toml の rex-dopa-monitor) として動かす。

Mac の上で動く Claude Code は自分で caffeinate し、Claude デスクトップアプリは遠隔のフォルダ・画面
操作の間だけ自分でスリープを止める。どちらも面倒を見ないのが、tailnet-relay の rex_exec のように
外から Rex にコマンドを走らせる作業なので、それだけを見る。

- rex_exec が作るセッション (ラベル mcp-) が 1 つでもある間 (= コマンドが走っている間) は作業中。
- 呼び出しと呼び出しの間 (クラウド側が考えている間) に寝ないよう、最後のセッションが消えてから
  LINGER_SECONDS 秒は持ち続ける。
- 作業中は dopa の control socket に接続して session.acquire し、終わったら session.release して切る。
  dopa のセッションは接続に紐づくので、この常駐が死ねば dopa 側で外れる。
- セッションの出入りは `rex events --all --json` で追い、取りこぼしに備えて 2 分ごとに一覧を読み直す。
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
REMOTE_LABEL_PREFIX = "mcp-"
LINGER_SECONDS = 300
RECONCILE_SECONDS = 120
VERSION = "0.2.0"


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


class Monitor:
    def __init__(self):
        self.lock = threading.Lock()
        self.remote = set()  # rex_exec のセッション
        self.last_busy = 0.0
        self.dopa = Dopa()

    def apply(self):
        now = time.monotonic()
        if self.remote:
            self.last_busy = now
        want = bool(self.remote) or now - self.last_busy < LINGER_SECONDS
        if want and not self.dopa.held:
            try:
                self.dopa.acquire()
                log("remote work: acquired dopa session", self.dopa.session_id)
            except Exception as e:
                log("acquire failed:", e)
        elif not want and self.dopa.held:
            sid = self.dopa.session_id
            self.dopa.release()
            log("idle: released dopa session", sid)

    def reconcile(self):
        out = subprocess.run([REX, "api", "call", "session.list", "{}"], capture_output=True, text=True, timeout=20)
        if out.returncode != 0:
            raise RuntimeError(out.stderr.strip()[:200])
        sessions = json.loads(out.stdout)["sessions"]
        with self.lock:
            self.remote = {
                s["session_id"] for s in sessions if (s.get("label") or "").startswith(REMOTE_LABEL_PREFIX)
            }
            self.apply()

    def on_event(self, ev):
        t, p = ev.get("type"), ev.get("payload", {})
        with self.lock:
            if t == "session_created":
                s = p.get("session", {})
                if not (s.get("label") or "").startswith(REMOTE_LABEL_PREFIX):
                    return
                self.remote.add(s["session_id"])
            elif t == "session_destroyed":
                if p.get("session_id") not in self.remote:
                    return
                self.remote.discard(p.get("session_id"))
            else:
                return
            self.apply()

    def tick(self):
        with self.lock:
            self.apply()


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
    mon = Monitor()
    events = subprocess.Popen([REX, "events", "--all", "--json"], stdout=subprocess.PIPE, text=True)
    mon.reconcile()  # events を開いてから読むので、その間の出入りは取りこぼさない
    log("started", f"remote={len(mon.remote)}")
    threading.Thread(target=timer_loop, args=(mon,), daemon=True).start()
    for line in events.stdout:
        try:
            mon.on_event(json.loads(line))
        except ValueError:
            continue
    with mon.lock:  # Rex サーバーが止まった。launchd が起こし直す。
        mon.dopa.release()
    log("rex events ended; exiting")
    sys.exit(1)


if __name__ == "__main__":
    main()
