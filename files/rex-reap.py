#!/usr/bin/env python3
"""Claude やエージェントが開いた Rex のセッションの取りこぼしを消す (Mac と OCI で 5 分ごと)。

Claude が作るセッションはラベルが claude- で始まる (reach スキルの決まり)。rex_exec のセッションは
tailnet-relay が終わりを見て閉じ、rex new で開いたものは開いた会話が kill する。それでも、relay の再起動で
見張りが消えた・Mac が寝て kill が届かなかった・会話が消し忘れた・git 等のページャが前に出たまま止まった、
というものが残るので、ここで拾う。

claude- で始まるセッションだけを候補にし、他のペインは取得しない。この接頭辞は暫定の運用規約で、
作成者を認証するものではない。そのうち消すのは、
- どのペインもコマンドが終わっている (last_exit がある) まま 2 分たったもの。relay が先に出力を残して
  閉じる間をあける。
- どのペインも終わっているかシェルのプロンプトかページャで、画面もペインの組も 60 分変わらないもの。
ページャがシェルの奥にいても、同じ端末に他の処理がなく、読み取り専用のコマンドから続く場合だけ拾う。
動いているものや状態が読めないものには触らない。削除の直前にも同じ状態か確かめる。
消す前に画面を ~/.local/state/rex-reap/captures/<セッション UUID>.log に残す。

状態は ~/.local/state/rex-reap/state.json (どのセッションをいつから同じ状態で見ているか)。
python3 rex-reap.py [--dry-run]。テストは files/rex_reap_test.py。
"""

from collections import defaultdict, namedtuple
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

PREFIX = "claude-"
SESSION_ID = re.compile(r"session:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})")
SHELLS = {"fish", "zsh", "bash"}
SHELL_WRAPPERS = SHELLS | {"sh", "dash"}
PAGERS = {"hunk", "less", "more", "most"}
READ_GIT = {"show", "log", "diff", "grep"}
READ_SYSTEMCTL = {"list-timers", "list-units", "list-unit-files", "show", "status"}
FISH_PROMPT = "( 'u') =3"
PS_FIELDS = "pid=,ppid=,stat=,tty=,lstart=,ucomm=,args="
PS_TIMEOUT = 5
PS_MAX_CHARS = 4 * 1024 * 1024
Process = namedtuple("Process", "pid ppid stat tty started name args")
ENDED_GRACE = 2 * 60
IDLE_LIMIT = 60 * 60
STATE_FILE = os.path.expanduser("~/.local/state/rex-reap/state.json")
MAC_REX = os.path.expanduser(
    "~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current"
    "/Rex Server.app/Contents/MacOS/rex"
)


def find_rex():
    for c in (os.environ.get("REX"), shutil.which("rex"), MAC_REX):
        if c and os.access(c, os.X_OK):
            return c
    sys.exit("rex-reap: rex が見つからない")


REX = None


def rex(*argv):
    """rex を呼んで (終了コード, 出力) を返す。止まっているサーバーは起こさない。"""
    try:
        p = subprocess.run(
            [REX, "--autostart=false", "--color", "never", *argv],
            capture_output=True, text=True, timeout=30,
        )
    except subprocess.TimeoutExpired:
        return 124, ""
    return p.returncode, p.stdout


def rex_json(*argv):
    code, out = rex(*argv)
    if code != 0:
        return None
    try:
        return json.loads(out)
    except ValueError:
        return None


def process_snapshot():
    """同じ端末のバックグラウンド処理も拾うため、前景 PID だけでなくホストの一覧を読む。"""
    try:
        p = subprocess.run(
            ["ps", "-axww", "-o", PS_FIELDS],
            capture_output=True, text=True, timeout=PS_TIMEOUT,
            env={**os.environ, "LC_ALL": "C"},
        )
    except (OSError, UnicodeError, subprocess.TimeoutExpired):
        return None
    if p.returncode != 0 or not p.stdout or len(p.stdout) > PS_MAX_CHARS:
        return None
    return parse_processes(p.stdout)


def parse_processes(output):
    by_pid, by_parent, by_tty = {}, defaultdict(list), defaultdict(set)
    for row in output.splitlines():
        fields = row.split(None, 10)
        if len(fields) < 10 or not all(v.isdecimal() for v in fields[:2]):
            return None
        pid, ppid = map(int, fields[:2])
        stat, tty = fields[2:4]
        started, name = " ".join(fields[4:9]), fields[9]
        if not re.fullmatch(r"[A-Za-z]{3} [A-Za-z]{3} \d{1,2} \d\d:\d\d:\d\d \d{4}", started):
            return None
        if pid in by_pid or not re.fullmatch(r"[A-Z][A-Za-z+<>N]*", stat):
            return None
        proc = Process(pid, ppid, stat, tty, started, name, fields[10] if len(fields) == 11 else "")
        by_pid[pid] = proc
        by_parent[ppid].append(proc)
        by_tty[tty].add(pid)
    return by_pid, by_parent, by_tty


def match_process(meta, by_pid):
    if not isinstance(meta, dict) or type(meta.get("pid")) is not int:
        return None
    name = meta.get("name")
    if not isinstance(name, str):
        return None
    name = os.path.basename(name).lstrip("-")
    p = by_pid.get(meta["pid"])
    if p and (p.name == name or {p.name, name} == {"sh", "dash"}):
        return p
    return None


def terminal_chain(process, snapshot):
    if not isinstance(process, dict) or snapshot is None:
        return None
    by_pid, by_parent, by_tty = snapshot
    root = match_process(process.get("child"), by_pid)
    foreground = match_process(process.get("foreground"), by_pid)
    if not root or not foreground or root.tty in {"?", "??", "-", ""}:
        return None
    chain, seen = [], set()
    p = root
    while p is not None:
        if len(chain) >= 16 or p.pid in seen or p.tty != root.tty or not p.stat.startswith("S"):
            return None
        seen.add(p.pid)
        chain.append(p)
        children = by_parent.get(p.pid, ())
        if len(children) > 1:
            return None
        p = children[0] if children else None
    if foreground.pid not in seen or by_tty[root.tty] != seen:
        return None
    return chain, foreground


def executable_name(word):
    return os.path.basename(word).lstrip("-")


def process_argv(p):
    if not sys.platform.startswith("linux"):
        # ps だけでは空白を含む引数の境界が分からない。先頭の verb だけを見る。
        return p.args.split()
    try:
        with open(f"/proc/{p.pid}/cmdline", "rb") as f:
            cmdline = f.read(8193)
    except OSError:
        return []
    if len(cmdline) > 8192 or not cmdline.endswith(b"\0"):
        return []
    words = [os.fsdecode(word) for word in cmdline[:-1].split(b"\0")]
    return words if " ".join(words) == p.args else []


def is_read_only(p):
    words = process_argv(p)
    if not words or executable_name(words[0]) != p.name:
        return False
    words = words[1:]
    if p.name == "git":
        while words:
            if words[0] == "-C" and sys.platform.startswith("linux") and len(words) >= 2:
                words = words[2:]
            elif words[0] in {"-p", "--paginate", "--no-optional-locks"}:
                words = words[1:]
            else:
                break
        return bool(words and words[0] in READ_GIT and not any(
            w.startswith("--o") or w == "--ext-diff" for w in words[1:]
        ))
    if p.name == "systemctl":
        return bool(words and words[0] in READ_SYSTEMCTL)
    return False


def is_pager(p):
    if p.name in PAGERS:
        return True
    # Linux の alternatives 名で起動された既知のページャだけを認める。
    if p.name == "pager" and p.args.split()[:1] in (["pager"], ["/usr/bin/pager"]):
        return os.path.basename(os.path.realpath("/usr/bin/pager")) in PAGERS
    return False


def is_pager_wrapper(p):
    words = p.args.split()
    if len(words) < 3 or executable_name(words[0]) not in SHELL_WRAPPERS or words[1] != "-c":
        return False
    # Git が起動する既知の単純なページャコマンドだけを通し、リダイレクトや複合コマンドは通さない。
    for command in (["hunk"], ["hunk", "pager"], ["less"], ["more"], ["most"], ["pager"]):
        if words[2:] in (command, command + command):
            return True
    return False


def interactive_shell(p):
    words = p.args.split()
    return bool(words and executable_name(words[0]) == p.name
                and all(v in {"-i", "-l", "--interactive", "--login"} for v in words[1:]))


def can_finish_after_pager(prefix, producer):
    if all(interactive_shell(p) for p in prefix):
        return True
    # シェルの後続作業までは ps では分からない。Linux の argv で単独コマンドだと確認できる場合だけ通す。
    if not sys.platform.startswith("linux") or len(prefix) != 1:
        return False
    words = process_argv(prefix[0])
    if len(words) != 3 or words[1] != "-c":
        return False
    command = words[2]
    if not re.fullmatch(r"[A-Za-z0-9_./:@=,%+ \t-]+", command):
        return False
    argv = process_argv(producer)
    return bool(argv and command.split() == argv)


def pager_chain(chain, foreground):
    if not all("+" in p.stat for p in chain[chain.index(foreground):]):
        return False
    if is_pager(chain[0]):
        return is_pager(foreground) and all(is_pager(p) for p in chain)
    i = 0
    while i < len(chain) and chain[i].name in SHELL_WRAPPERS:
        i += 1
    if i == len(chain) or not can_finish_after_pager(chain[:i], chain[i]):
        return False
    if not is_read_only(chain[i]):
        # 以前から Rex 自身が前景のページャを認識する形に限る。
        return is_pager(foreground) and all(is_pager(p) for p in chain[i:])
    i += 1
    while i < len(chain) and chain[i].name in SHELL_WRAPPERS:
        if not is_pager_wrapper(chain[i]):
            return False
        i += 1
    return i < len(chain) and all(is_pager(p) for p in chain[i:])


def block_state(process, snapshot, screen):
    """状態と、安定性の判断に使う版 (画面は呼び出し元で加える) を返す。"""
    if isinstance(process, dict) and isinstance(process.get("last_exit"), dict) and process["last_exit"]:
        return "ended", process["last_exit"]
    proof = terminal_chain(process, snapshot)
    if proof is None:
        return "running", None
    chain, foreground = proof
    if pager_chain(chain, foreground):
        return "pager", chain
    if foreground.name in SHELLS:
        interactive = interactive_shell(foreground)
        tail = screen.rstrip().splitlines()[-1:]
        if interactive and len(chain) == 1 and tail and (
            tail[0] == FISH_PROMPT or tail[0].endswith(("$", "#", "%", "❯"))
        ):
            return "prompt", chain
        # login の下で実際に見えた fish のプロンプトに限定し、別のラッパーに広げない。
        if (interactive and len(chain) == 2 and chain[0].name == "login"
                and foreground == chain[-1] and foreground.name == "fish"
                and tail == [FISH_PROMPT]):
            return "prompt", chain
    return "running", None


def decide(states, fingerprint, record, now):
    """1 つのセッションの扱いを決める。(kill するか, 新しい記録 (None なら記録を消す)) を返す。

    states: ペインごとの ended・prompt・pager・running。fingerprint: ペインの組・状態・画面のハッシュ。
    record: 前回までの {"fp", "since"} か None。
    """
    if not states or "running" in states:
        return False, None
    limit = ENDED_GRACE if all(s == "ended" for s in states) else IDLE_LIMIT
    if not record or record.get("fp") != fingerprint:
        return False, {"fp": fingerprint, "since": now}
    return now - record["since"] >= limit, record


def is_target(label):
    return isinstance(label, str) and label.startswith(PREFIX)


def save_capture(sid, screens, state_file=None):
    match = SESSION_ID.fullmatch(sid)
    if not match:
        raise ValueError("不正なセッション ID")
    directory = os.path.join(os.path.dirname(state_file or STATE_FILE), "captures")
    os.makedirs(directory, mode=0o700, exist_ok=True)
    info = os.lstat(directory)
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o700):
        raise PermissionError("画面の保存先は所有者専用の実ディレクトリでなければならない")

    # tmp は同じディレクトリ内に 0600 で作成する。rename は既存リンクをたどらない。
    fd, tmp = tempfile.mkstemp(prefix=".capture-", dir=directory)
    path = os.path.join(directory, match[1] + ".log")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write("\n".join(screens))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def scan_session(sid, snapshot):
    """ペインを全件読めないか、構成が変わった場合は見送る。"""
    blocks = rex_json("block", "ls", "-s", sid, "--json")
    if not isinstance(blocks, dict) or not isinstance(blocks.get("blocks"), list):
        return None
    ids = []
    for block in blocks["blocks"]:
        if not isinstance(block, dict) or not isinstance(block.get("block_id"), str) or not block["block_id"]:
            return None
        ids.append(block["block_id"])
    if len(ids) != len(set(ids)):
        return None
    processes, screens = [], []
    for b in sorted(ids):
        code, screen = rex("capture", "-s", sid, "-b", b, "--trim", "--unwrap")
        if code != 0:
            return None
        screens.append(screen)
        processes.append(rex_json("block", "call", "-s", sid, "-b", b, "process"))
    table = snapshot()
    h = hashlib.sha256()
    states = []
    for b, process, screen in zip(sorted(ids), processes, screens):
        state, evidence = block_state(process, table, screen)
        states.append(state)
        h.update(json.dumps((b, state, evidence, screen), sort_keys=True).encode())
    return states, h.hexdigest(), screens


def session_label(sid):
    ls = rex_json("ls", "--json")
    if not isinstance(ls, dict) or not isinstance(ls.get("sessions"), list):
        return None
    labels = [s.get("label") or "" for s in ls["sessions"]
              if isinstance(s, dict) and s.get("session_id") == sid]
    return labels[0] if len(labels) == 1 else None


def load_state():
    try:
        with open(STATE_FILE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_state(state):
    os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f)
    os.replace(tmp, STATE_FILE)


def main():
    global REX
    dry = "--dry-run" in sys.argv[1:]
    REX = find_rex()
    ls = rex_json("ls", "--json")
    if ls is None:
        print("rex-reap: Rex サーバーに届かない。何もしない")
        return
    old, new, now = load_state(), {}, time.time()
    table = None
    for s in ls.get("sessions", []):
        sid, label = s.get("session_id"), s.get("label") or ""
        if not isinstance(sid, str) or not SESSION_ID.fullmatch(sid) or not is_target(label):
            continue
        if table is None:
            table = process_snapshot()
        scanned = scan_session(sid, lambda: table)
        if scanned is None:
            continue
        states, fp, screens = scanned
        kill, record = decide(states, fp, old.get(sid), now)
        if record:
            new[sid] = record
        if not kill:
            continue
        confirmed = scan_session(sid, process_snapshot)
        if confirmed is None or confirmed[:2] != scanned[:2] or session_label(sid) != label:
            new.pop(sid, None)
            continue
        screens = confirmed[2]
        what = "終わった" if all(x == "ended" for x in states) else "放置された"
        if dry:
            print(f"rex-reap: (dry-run) {what} {label} {sid} を消す")
            continue
        try:
            save_capture(sid, screens)
        except (OSError, ValueError) as e:
            print(f"rex-reap: {label} の画面を残せないので消さない: {e}")
            continue
        code, _ = rex("kill", sid)
        print(f"rex-reap: {what} {label} {sid} を消した" if code == 0 else f"rex-reap: {label} を消せなかった (exit {code})")
        new.pop(sid, None)
    if not dry:
        save_state(new)


if __name__ == "__main__":
    main()
