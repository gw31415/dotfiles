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
- 2 秒ごとにプロセスの一覧を読み、次のプロセスが 1 つでもあれば作業中とみなす (詳しくは work_processes)。
  - Rex の端末 (Rex サーバーの子) の下と、その端末 (tty) にいるプロセス。ただし対話のシェル (fish など、
    -c もスクリプトも無いもの) と、IGNORE の対話プログラム (nvim・less・claude など) は作業でない。対話プログラムの
    下は、シェルを通して走らせたもの (nvim の :make や :terminal の中、claude の Bash) だけを作業と数える。
  - どこで動く claude (Rex の端末・Claude デスクトップ・ほかの端末) でも、Bash のシェル (~/.claude/shell-snapshots
    を読む zsh -c。claude の子で、自分のセッションを作る) とその下。
  - 親が終わって launchd に引き取られたジョブ (親が 1、プロセスグループの長がもういない)。nohup・disown の残り。
  - Cowork の VM (Virtualization.framework の VirtualMachine)。
  - このうち親の終わったジョブと claude の Bash の下は、CPU を STALE_SECONDS (30 分) 使っていなければ止まっている
    とみなして数えない (出力を待ったまま固まったパイプの tail などで、いつまでも持ち続けないため)。
- Claude Code の応答中: files/claude-awake-hook.py が UserPromptSubmit で書く印 (CLAUDE_MARK_DIR) と、
  その記録 (transcript) の末尾を読み、Stop hook が全部終わったしるし (stop_hook_summary) の後に会話が
  続いていなければ応答は終わった、と判断する。印を書いた時より後にまだ何も書かれていなければ応答中。
- 作業 (上のプロセス、応答中の Claude Code、working の記録) が無くなってからも WORK_LINGER_SECONDS 秒は持つ
  (終わった作業を受けて次が始まるまでの間と、見に行くまでの 2 秒の間に寝ないため)。
- dopa を持っている間、作業中と数えている記録の id を ACK_FILE に書く (1 行目は自分の pid)。tailnet-relay の
  rex_exec は、自分の記録の id がここに載るのを見てからコマンドを走らせる。Claude Code の応答中のセッションは
  cc-<session_id> と書き、claude-awake-hook.py はこれを見てから応答を始めさせる。dopa を持っていなければ id は書かない。
  証明と前提は config/tailnet-relay/proof/。
"""

import json
import os
import re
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
VERSION = "0.6.0"
ACK_FILE = os.path.expanduser("~/Library/Caches/rex-dopa-monitor/working")
CLAUDE_MARK_DIR = os.path.expanduser("~/Library/Caches/rex-dopa-monitor/claude")
POLL_SECONDS = 2
# 残ったジョブ (STALE_KINDS の理由で数えたもの) は、CPU をこれだけ使わなければ止まっているとみなして数えない。
# CPU を使い直せば次の見回りでまた数える。
STALE_SECONDS = 30 * 60
STALE_KINDS = ("orphan:", "claude:")
LOG_FILE = os.path.expanduser("~/Library/Logs/rex-dopa-monitor.log")
WORK_LINGER_SECONDS = 60
SHELLS = {"sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "nu"}
# 対話のシェルと同じく、それ自体は作業でなく、下を見るだけのもの (Rex は端末で /usr/bin/login からシェルを始める)。
TRANSPARENT = {"login"}
# 開いたまま入力を待つ対話プログラム。これ自体と、その下でシェルを通さずに動くもの (LSP・MCP サーバーなど) は
# 作業と数えない。足すときは、入力待ちのあいだ何もしないものだけ。
IGNORE = {
    "nvim", "vim", "vi", "view", "less", "more", "man", "most", "top", "htop", "btop",
    "claude", "tig", "lazygit", "yazi", "hunk",
}
# 親が終わっても残るのが普通のもの (Electron のクラッシュ報告の常駐など)。
ORPHAN_IGNORE = re.compile(r"crashpad_handler$")
VM_PROCESS = "com.apple.Virtualization.VirtualMachine"
SNAPSHOT = "/.claude/shell-snapshots/"


def log(*args):
    """LOG_FILE に足す。毎回開き直すので、消されても次の行で作り直す。"""
    line = " ".join([time.strftime("%Y-%m-%d %H:%M:%S")] + [str(a) for a in args]) + "\n"
    try:
        with open(LOG_FILE, "a") as f:
            f.write(line)
    except OSError:
        print(line, end="", flush=True)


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
        self.procs = {}  # pid -> 作業中と数えた理由
        self.cc = set()  # 応答中の Claude Code のセッション
        self.last_work = 0.0
        self.dopa = Dopa()

    def agents_working(self):
        return any(s == "working" for s in self.status.values())

    def apply(self):
        now = time.monotonic()
        if self.remote:
            self.last_remote = now
        if self.procs or self.cc or self.agents_working():
            self.last_work = now
        want = (
            self.agents_working()
            or bool(self.remote)
            or now - self.last_remote < LINGER_SECONDS
            or now - self.last_work < WORK_LINGER_SECONDS
        )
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
        ids = {k[2] for k, s in self.status.items() if s == "working" and k[2]} | {"cc-" + c for c in self.cc}
        ids = sorted(ids) if self.dopa.held else []
        try:
            write_ack(ids)
        except OSError as e:
            log("ack write failed:", e)

    def describe(self):
        busy = sorted({k[1][-6:] for k, s in self.status.items() if s == "working"})
        procs = sorted(set(self.procs.values()))[:6]
        cc = sorted(c[:8] for c in self.cc)
        return f"(agents={busy} remote={len(self.remote)} procs={procs} claude={cc})"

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

    def set_procs(self, procs, cc):
        with self.lock:
            if set(procs.values()) != set(self.procs.values()) or cc != self.cc:
                log("work:", sorted(set(procs.values()))[:8], "claude:", sorted(c[:8] for c in cc))
            self.procs, self.cc = procs, cc
            self.apply()


def ps_rows():
    """[(pid, ppid, pgid, uid, tty, name, args)]。name は実行ファイルの名前 (ログインシェルの - は外す)。"""
    def run(fmt):
        out = subprocess.run(["ps", "-A", "-ww", "-o", fmt], capture_output=True, text=True, timeout=20).stdout
        return out.splitlines()

    args = {}
    for line in run("pid=,args="):
        f = line.split(None, 1)
        if f:
            args[int(f[0])] = f[1] if len(f) > 1 else ""
    rows = []
    for line in run("pid=,ppid=,pgid=,uid=,tty=,comm="):
        f = line.split(None, 5)
        if len(f) < 6:
            continue
        pid = int(f[0])
        rows.append((pid, int(f[1]), int(f[2]), int(f[3]), f[4], os.path.basename(f[5]).lstrip("-"), args.get(pid, "")))
    return rows


def command_mode(args):
    """シェルが -c かスクリプトで動いている (対話でない) か。"""
    for tok in args.split()[1:]:
        if tok in ("-c", "--command") or (re.fullmatch(r"-[a-zA-Z]+", tok) and "c" in tok):
            return True
        if not tok.startswith("-"):
            return True
    return False


def work_processes(rows, uid):
    """作業中と数えるプロセス {pid: 理由}。

    1. Rex の端末 (Rex サーバーの子で tty があるもの) の下を見る。対話のシェルと IGNORE は作業でない。
       IGNORE の下は、シェルを通ったもの (claude ならその Bash のシェル) から先だけ作業。作業の下は全部作業。
       その端末 (tty) にいて木から外れたもの (親が終わったジョブなど) も同じに分ける。
    2. どこの claude でも、その下の Bash のシェルから先は作業。
    3. 親が launchd (1) で、プロセスグループの長がもういないもの (nohup・disown で残したジョブ)。
    4. Cowork の VM。
    """
    by = {r[0]: r for r in rows}
    kids = {}
    for r in rows:
        kids.setdefault(r[1], []).append(r[0])
    work = {}
    seen = set()

    def all_work(pid, why):
        stack = [pid]
        while stack:
            p = stack.pop()
            if p in work:
                continue
            work[p] = why
            seen.add(p)
            stack.extend(kids.get(p, []))

    def visit(pid, under, why):
        """under: None (ふつう) か、IGNORE の名前 (その下にいる)。"""
        if pid in seen:
            return
        seen.add(pid)
        _, _, _, _, _, name, args = by[pid]
        if under is not None:
            via_shell = SNAPSHOT in args if under == "claude" else name in SHELLS
            if not via_shell:
                for k in kids.get(pid, []):
                    visit(k, under, why)
                return
        if name in TRANSPARENT or (name in SHELLS and not command_mode(args)):
            for k in kids.get(pid, []):
                visit(k, None, why)
        elif name in IGNORE:
            for k in kids.get(pid, []):
                visit(k, name, why)
        else:
            seen.discard(pid)
            all_work(pid, f"{why}:{name}")

    rex = [r[0] for r in rows if r[5] == "rex" and r[6].startswith("/") and "/Rex Server.app/Contents/MacOS/rex server " in r[6]]
    roots = [r for r in rows if r[1] in rex and r[4] not in ("??", "")]
    for r in roots:
        visit(r[0], None, "rex")
    ttys = {r[4] for r in roots}
    for r in rows:
        if r[4] in ttys and r[0] not in seen and r[3] == uid:
            visit(r[0], None, "rex")
    for r in rows:
        if r[5] == "claude" and r[3] == uid:
            for k in kids.get(r[0], []):
                if SNAPSHOT in by[k][6]:
                    all_work(k, "claude:bash")
    for r in rows:
        pid, ppid, pgid, ruid, _, name, args = r
        if ruid != uid:
            continue
        if ppid == 1 and pgid != pid and pgid not in by and not ORPHAN_IGNORE.search(name):
            all_work(pid, f"orphan:{name}")
        elif VM_PROCESS in args or name == VM_PROCESS:
            all_work(pid, "cowork-vm")
    return work


def cpu_times():
    """{pid: ps の time (CPU を使った時間の文字列)}。比べるだけなので文字列のまま。"""
    out = subprocess.run(["ps", "-A", "-o", "pid=,time="], capture_output=True, text=True, timeout=20).stdout
    cpu = {}
    for line in out.splitlines():
        f = line.split()
        if len(f) == 2:
            cpu[int(f[0])] = f[1]
    return cpu


def drop_stale(procs, cpu, track, now):
    """残ったジョブのうち、STALE_SECONDS の間 CPU を使っていないものを除く。

    track は {pid: (CPU の時間, 最後に変わった時刻, 止まったと記録済みか)} で、呼ぶたびに書き換える。
    初めて見たときを変わった時刻とする。返り値は (残す procs, 今回はじめて止まったとみなした {pid: 理由})。"""
    kept, newly = {}, {}
    for pid, why in procs.items():
        c = cpu.get(pid)
        old = track.get(pid)
        if old is None or old[0] != c:
            old = track[pid] = (c, now, False)
        if why.startswith(STALE_KINDS) and now - old[1] >= STALE_SECONDS:
            if not old[2]:
                newly[pid] = why
                track[pid] = (old[0], old[1], True)
            continue
        kept[pid] = why
    for pid in [p for p in track if p not in procs]:
        del track[pid]
    return kept, newly


def transcript_working(path, size0):
    """記録の size0 より後を読み、まだ応答中か。印より後に会話が何も無ければ応答中 (始まったところ)。"""
    try:
        size = os.path.getsize(path)
        start = max(size0, size - (1 << 20))
        with open(path, "rb") as f:
            f.seek(start)
            data = f.read()
    except OSError:
        return True  # 最初のプロンプトではまだ記録が無い
    last = None
    lines = data.split(b"\n")
    if start > size0:
        lines = lines[1:]  # 途中から読んだ最初の行は切れている
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        t = d.get("type")
        if t == "system":
            if d.get("subtype") == "stop_hook_summary":
                last = "idle"
        elif t in ("user", "assistant", "api-request"):
            content = (d.get("message") or {}).get("content")
            text = content if isinstance(content, str) else json.dumps(content or "")
            last = "idle" if "[Request interrupted by user" in text else "working"
    return last != "idle"


def claude_sessions(rows):
    """応答中の Claude Code のセッション id。印の pid がもう claude でなければ印を消す。"""
    alive = {r[0] for r in rows if r[5] == "claude"}
    busy = set()
    try:
        names = os.listdir(CLAUDE_MARK_DIR)
    except OSError:
        return busy
    for sid in names:
        if sid.endswith(".tmp"):
            continue
        path = os.path.join(CLAUDE_MARK_DIR, sid)
        try:
            with open(path) as f:
                m = json.load(f)
        except (OSError, ValueError):
            continue
        if m.get("pid") not in alive:
            try:
                os.unlink(path)
            except OSError:
                pass
            continue
        if transcript_working(m.get("transcript", ""), int(m.get("size", 0))):
            busy.add(sid)
    return busy


def proc_loop(mon):
    """POLL_SECONDS ごとにプロセスと Claude Code の応答を読む。印が書かれたらすぐ読む (hook が ack を待つので)。"""
    uid = os.getuid()
    track = {}
    while True:
        try:
            rows = ps_rows()
            procs, stale = drop_stale(work_processes(rows, uid), cpu_times(), track, time.monotonic())
            if stale:
                by = {r[0]: r for r in rows}
                log("stale (CPU を", STALE_SECONDS // 60, "分使っていないので数えない):",
                    [f"{pid} {by[pid][6][:80]}" for pid in sorted(stale) if pid in by])
            mon.set_procs(procs, claude_sessions(rows))
        except Exception as e:
            log("process scan failed:", e)
        try:
            before = os.stat(CLAUDE_MARK_DIR).st_mtime_ns
        except OSError:
            before = None
        for _ in range(POLL_SECONDS * 10):
            time.sleep(0.1)
            try:
                if os.stat(CLAUDE_MARK_DIR).st_mtime_ns != before:
                    break
            except OSError:
                pass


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
    threading.Thread(target=proc_loop, args=(mon,), daemon=True).start()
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
