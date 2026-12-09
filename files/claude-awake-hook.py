#!/usr/bin/env python3
"""Claude Code (ターミナルでも Claude デスクトップでも) の応答中に Mac を寝かせないための hook。

UserPromptSubmit で、このセッションの印 (claude の pid と記録 (transcript) の場所、その時の記録の
大きさ) を MARK_DIR に書き、rex-dopa-monitor が ack ファイルに cc-<session_id> を載せる (= dopa を
持った) のを待ってから応答を始めさせる。10 秒で載らなければプロンプトを止めて知らせる (exit 2)。
応答が終わったかどうかは rex-dopa-monitor が記録の末尾から読む (Stop hook が全部終わると
stop_hook_summary が書かれる。Stop hook に止められて続けるときは、その後に会話が続く)。
Stop には何もしない hook を置き、Stop hook が 1 つも無くても stop_hook_summary が書かれるようにする。

`--install` で ~/.claude/settings.json にこの hook を足す (ほかの設定と hook はそのまま)。
Mac でないとき、rex-dopa-monitor が無いときは何もしない。証明と前提は config/tailnet-relay/proof/。
"""

import json
import os
import subprocess
import sys
import time

CACHE = os.path.expanduser("~/Library/Caches/rex-dopa-monitor")
ACK_FILE = os.path.join(CACHE, "working")
MARK_DIR = os.path.join(CACHE, "claude")
SETTINGS = os.path.expanduser("~/.claude/settings.json")
SELF = os.path.expanduser("~/.config/mise/files/claude-awake-hook.py")
GATE_SECONDS = 10


def claude_pid():
    """hook を走らせている claude の pid (hook は claude の子か孫)。"""
    pid = os.getppid()
    for _ in range(4):
        out = subprocess.run(["ps", "-o", "ppid=,comm=", "-p", str(pid)], capture_output=True, text=True).stdout.split(None, 1)
        if len(out) < 2:
            return None
        if os.path.basename(out[1].strip()) == "claude":
            return pid
        pid = int(out[0])
    return None


def acked(ack_id):
    try:
        with open(ACK_FILE) as f:
            lines = f.read().split("\n")
        os.kill(int(lines[0].removeprefix("pid ")), 0)
    except (OSError, ValueError):
        return False
    return ack_id in lines[1:]


def prompt(data):
    sid, path = data.get("session_id"), data.get("transcript_path") or ""
    pid = claude_pid()
    if not sid or not pid:
        return 0
    try:
        size = os.path.getsize(path)
    except OSError:
        size = 0
    os.makedirs(MARK_DIR, exist_ok=True)
    mark = os.path.join(MARK_DIR, sid)
    with open(mark + ".tmp", "w") as f:
        json.dump({"pid": pid, "transcript": path, "size": size, "at": time.time()}, f)
    os.replace(mark + ".tmp", mark)
    for _ in range(GATE_SECONDS * 10):
        if acked("cc-" + sid):
            return 0
        time.sleep(0.1)
    print(
        "rex-dopa-monitor が 10 秒で応えないので、Mac が途中で寝ないことを確かめられません。"
        "`launchctl kickstart -k gui/$(id -u)/dev.mise.rex-dopa-monitor` で起こしてから送り直してください"
        " (ログ: ~/Library/Logs/rex-dopa-monitor.log)。",
        file=sys.stderr,
    )
    return 2


def install():
    try:
        with open(SETTINGS) as f:
            cfg = json.load(f)
    except FileNotFoundError:
        cfg = {}
    hooks = cfg.setdefault("hooks", {})
    # Claude デスクトップは PATH を引き継がないので、macOS の python3 を名指しする (標準ライブラリだけで動く)
    cmd = f"/usr/bin/python3 {SELF.replace(os.path.expanduser('~'), '$HOME')}"
    changed = False
    for event, timeout in (("UserPromptSubmit", GATE_SECONDS + 5), ("Stop", 5)):
        want = {"type": "command", "command": cmd, "timeout": timeout}
        groups = hooks.setdefault(event, [])
        ours = [g for g in groups if any("claude-awake-hook.py" in h.get("command", "") for h in g.get("hooks", []))]
        if ours == [{"hooks": [want]}]:
            continue
        groups[:] = [g for g in groups if g not in ours] + [{"hooks": [want]}]
        changed = True
    if changed:
        os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
        tmp = SETTINGS + ".tmp"
        with open(tmp, "w") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.chmod(tmp, 0o600)
        os.replace(tmp, SETTINGS)
    print("claude-awake-hook:", "installed" if changed else "already installed")


def main():
    if sys.argv[1:] == ["--install"]:
        install()
        return 0
    if sys.platform != "darwin" or not os.path.isdir(CACHE):
        return 0
    try:
        data = json.load(sys.stdin)
    except ValueError:
        return 0
    if data.get("hook_event_name") == "UserPromptSubmit":
        return prompt(data)
    return 0  # Stop: 何もしない (stop_hook_summary を必ず書かせるため)


if __name__ == "__main__":
    sys.exit(main())
