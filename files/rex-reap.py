#!/usr/bin/env python3
"""Claude やエージェントが開いた Rex のセッションの取りこぼしを消す (Mac と OCI で 5 分ごと)。

Claude が作るセッションはラベルが claude- で始まる (reach スキルの決まり)。rex_exec のセッションは
tailnet-relay が終わりを見て閉じ、rex new で開いたものは開いた会話が kill する。それでも、relay の再起動で
見張りが消えた・Mac が寝て kill が届かなかった・会話が消し忘れた・git 等のページャが前に出たまま止まった、
というものが残るので、ここで拾う。

ラベルが user- で始まるセッション (user-session など) には一切触らない。対象にするのは claude- で
始まるセッションと、claude- 以外のラベルでもペインにページャ (hunk・less・more・most) が前に出ている
セッション (rin- や blog- など。ページャが無ければ従来どおり claude- のみ対象)。そのうち消すのは、
- どのペインもコマンドが終わっている (last_exit がある) まま 2 分たったもの。relay が先に出力を残して
  閉じる間をあける。
- どのペインも終わっているかシェルのプロンプトかページャで、画面もペインの組も 60 分変わらないもの。
動いているもの (シェルのプロンプトやページャ以外が前に出ているペインが 1 つでもある) には触らない。
消す前に画面を /tmp/rex_exec-<ラベル>.log に残す (relay が残すのと同じ場所)。

状態は ~/.local/state/rex-reap/state.json (どのセッションをいつから同じ状態で見ているか)。
python3 rex-reap.py [--dry-run]。テストは files/rex_reap_test.py。
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time

PREFIX = "claude-"
USER_PREFIX = "user-"
SHELLS = {"fish", "zsh", "bash"}
PAGERS = {"hunk", "less", "more", "most"}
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


def block_state(process):
    """ペインの process の結果を ended・prompt・pager・running に分ける。"""
    if not isinstance(process, dict):
        return "running"  # 読めないものは動いているとみなす (消さない側に倒す)
    if process.get("last_exit") is not None:
        return "ended"
    child, fg = process.get("child") or {}, process.get("foreground") or {}
    name = (fg.get("name") or "").lstrip("-")
    if child.get("pid") is not None and fg.get("pid") == child.get("pid") and name in SHELLS:
        return "prompt"
    if name in PAGERS:
        return "pager"
    return "running"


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


def is_target(label, states):
    """このセッションを消す判定の対象にするか。"""
    if label.startswith(USER_PREFIX):
        return False
    return label.startswith(PREFIX) or "pager" in states


def safe(label):
    return re.sub(r"[^A-Za-z0-9._-]", "_", label).lstrip(".")


def scan_session(sid):
    """ペインごとの状態と画面を集める。途中で読めなくなったら None (今回は見送る)。"""
    blocks = rex_json("block", "ls", "-s", sid, "--json")
    if blocks is None:
        return None
    ids = sorted({b["block_id"] for b in blocks.get("blocks", []) if b.get("block_id")})
    states, screens = [], []
    for b in ids:
        states.append(block_state(rex_json("block", "call", "-s", sid, "-b", b, "process")))
        code, screen = rex("capture", "-s", sid, "-b", b, "--trim", "--unwrap")
        if code != 0:
            return None
        screens.append(screen)
    h = hashlib.sha256()
    for b, s, scr in zip(ids, states, screens):
        h.update(f"{b}\0{s}\0{scr}\0".encode())
    return states, h.hexdigest(), screens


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
    for s in ls.get("sessions", []):
        sid, label = s.get("session_id"), s.get("label") or ""
        if not sid or label.startswith(USER_PREFIX):
            continue
        scanned = scan_session(sid)
        if scanned is None:
            continue
        states, fp, screens = scanned
        if not is_target(label, states):
            continue
        kill, record = decide(states, fp, old.get(sid), now)
        if record:
            new[sid] = record
        if not kill:
            continue
        what = "終わった" if all(x == "ended" for x in states) else "放置された"
        if dry:
            print(f"rex-reap: (dry-run) {what} {label} {sid} を消す")
            continue
        try:
            with open(f"/tmp/rex_exec-{safe(label) or safe(sid)}.log", "w") as f:
                f.write("\n".join(screens))
        except OSError as e:
            print(f"rex-reap: {label} の画面を残せないので消さない: {e}")
            continue
        code, _ = rex("kill", sid)
        print(f"rex-reap: {what} {label} {sid} を消した" if code == 0 else f"rex-reap: {label} を消せなかった (exit {code})")
        new.pop(sid, None)
    if not dry:
        save_state(new)


if __name__ == "__main__":
    main()
