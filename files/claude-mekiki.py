#!/usr/bin/env python3
"""Claude Code に mekiki (https://github.com/sahenjp/mekiki) の PreToolUse hook をつなぐ。

`mekiki setup --hook` が出す hook を ~/.claude/settings.json に足す (ほかの設定と hook はそのまま)。
Bash のコマンドの中の導入 (npm install・pip install・cargo add など) を調べ、怪しいパッケージは
deny で止める。Mac と OCI の Claude Code (端末・Rex・Claude デスクトップの Code) がこの設定を読む。

- PATH を引き継がない起動 (Claude デスクトップ、rex、systemd の unit から呼ばれる claude) でも動くよう、
  mise の版に依存しない latest の symlink を名指しする。mekiki 本体は config.toml の [tools]。
- MCP (`mekiki setup --client` の `claude mcp add`) は入れない。MCP はどのマシンにも claude mcp add で
  登録しない決まり (oci:mcp-portal)。ほかの使い方は oci:mekiki-gate スキルが CLI で受け持つ。
- 何度実行してもよい (足してあれば何もしない)。config.toml の [bootstrap.hooks.post-tools] から呼ぶ。
"""

import json
import os
import sys

SETTINGS = os.path.expanduser("~/.claude/settings.json")
BIN = "$HOME/.local/share/mise/installs/github-sahenjp-mekiki/latest/mekiki"


def install():
    # 本体が無いのに hook だけ足すと、Bash を使うたびに hook がエラーになる。
    if not os.path.exists(os.path.expandvars(BIN)):
        return "skipped (mekiki が入っていない。mise install のあとでもう一度)"
    try:
        with open(SETTINGS) as f:
            cfg = json.load(f)
    except FileNotFoundError:
        cfg = {}
    groups = cfg.setdefault("hooks", {}).setdefault("PreToolUse", [])
    want = {"matcher": "Bash", "hooks": [{"type": "command", "command": f"{BIN} hook --format claude-code"}]}
    ours = [g for g in groups if any("mekiki hook" in h.get("command", "") for h in g.get("hooks", []))]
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
    if sys.argv[1:] != ["--install"]:
        print("usage: claude-mekiki.py --install", file=sys.stderr)
        return 2
    print("claude-mekiki: hook", install())
    return 0


if __name__ == "__main__":
    sys.exit(main())
