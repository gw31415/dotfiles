#!/usr/bin/env python3
"""Claude Code の起動時に、開いている定期ジョブの失敗 (job-failure イシュー) を知らせる。

各 repo の GitHub Actions が失敗すると .github/workflows/job-failure.yml がラベル job-failure の
イシューを開く (dotfiles:job-failures スキル)。この SessionStart hook はその一覧を GitHub の検索で
取り、開いているものがあれば数行を出す (Claude Code はそれを会話の文脈として受け取る)。
無ければ何も出さない。

- 検索の結果は ~/.cache/claude-job-failures-v2.json に 10 分置き、そのあいだは GitHub に聞かない。
- gh が無い・ログインしていない・時間切れのときは、古い控えを使うか何も出さない (起動を止めない)。
- `--install` で ~/.claude/settings.json の SessionStart に足す (ほかの設定と hook はそのまま)。
  config.toml の [bootstrap.hooks.post-tools] から呼ぶ。何度実行してもよい。
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time

OWNER = "gw31415"
SETTINGS = os.path.expanduser("~/.claude/settings.json")
CACHE = os.path.expanduser("~/.cache/claude-job-failures-v2.json")
SELF = "$HOME/.config/mise/files/claude-job-failures.py"
TTL = 600


def gh():
    # Claude デスクトップや rex から起動すると PATH に mise の shims が無いことがある。
    return shutil.which("gh") or next(
        (p for p in (os.path.expanduser("~/.local/share/mise/shims/gh"), "/opt/homebrew/bin/gh") if os.path.exists(p)),
        None,
    )


def fetch():
    try:
        st = os.stat(CACHE)
        with open(CACHE) as f:
            cached = json.load(f)
        if time.time() - st.st_mtime < TTL:
            return cached
    except (OSError, ValueError):
        cached = None
    bin = gh()
    if not bin:
        return cached
    try:
        out = subprocess.run(
            [bin, "search", "issues", "--owner", OWNER, "--label", "job-failure", "--state", "open",
             "--limit", "20", "--json", "number,repository"],
            capture_output=True, text=True, timeout=5, check=True,
        ).stdout
        issues = json.loads(out)
    except (subprocess.SubprocessError, OSError, ValueError):
        return cached
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    with open(CACHE, "w") as f:
        json.dump(issues, f)
    return issues


def report():
    issues = fetch()
    if not isinstance(issues, list):
        return
    identifiers = set()
    for row in issues:
        if not isinstance(row, dict) or not isinstance(row.get("repository"), dict):
            continue
        repo = row["repository"].get("nameWithOwner")
        number = row.get("number")
        if not isinstance(repo, str) or type(number) is not int or not 0 < number < 2**63:
            continue
        owner, slash, name = repo.partition("/")
        if (slash and owner.lower() == OWNER.lower() and name not in (".", "..")
                and re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", name)):
            identifiers.add((repo, number))
    if not identifiers:
        return
    print("未対応の定期ジョブの失敗があります (dotfiles:job-failures スキル):")
    # タイトル・本文・API が返した URL はモデルへのフック出力に含めない。
    for repo, number in sorted(identifiers):
        print(f"- {repo}#{number}: https://github.com/{repo}/issues/{number}")
    print("関係する作業のときや、聞かれたときに扱う。成功時は CI がイシューを閉じる。")


def install():
    try:
        with open(SETTINGS) as f:
            cfg = json.load(f)
    except FileNotFoundError:
        cfg = {}
    groups = cfg.setdefault("hooks", {}).setdefault("SessionStart", [])
    want = {"hooks": [{"type": "command", "command": f"python3 {SELF}", "timeout": 8}]}
    ours = [g for g in groups if any("claude-job-failures.py" in h.get("command", "") for h in g.get("hooks", []))]
    if ours == [want]:
        return "already installed"
    groups[:] = [g for g in groups if g not in ours] + [want]
    os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
    tmp = SETTINGS + ".tmp"
    with open(tmp, "w") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, SETTINGS)
    return "installed"


def main():
    if sys.argv[1:] == ["--install"]:
        print("claude-job-failures: hook", install())
        return 0
    if sys.argv[1:]:
        print("usage: claude-job-failures.py [--install]", file=sys.stderr)
        return 2
    try:
        report()
    except Exception:  # 起動を止めない
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
