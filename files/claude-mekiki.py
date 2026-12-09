#!/usr/bin/env python3
"""Claude Code に mekiki (https://github.com/sahenjp/mekiki) をつなぐ。

`mekiki setup --client claude-code` と `mekiki setup --hook` が出す内容を反映する:
- ~/.claude/settings.json の PreToolUse (matcher Bash) に `mekiki hook --format claude-code` を足す。
  怪しいパッケージの導入コマンドは exit 2 で止まる。ほかの設定と hook はそのまま。
- user scope の MCP サーバー mekiki (`mekiki mcp`) を `claude mcp add -s user` で足す (~/.claude.json)。

mekiki 本体は mise (config.oci.toml の [tools]) が入れる。hook と MCP は PATH を引き継がない起動
(rex、systemd の unit から呼ばれる claude) でも動くよう、版に依存しない latest の symlink を名指しする。
何度実行してもよい (足してあれば何もしない)。config.oci.toml の [bootstrap.hooks.post-tools] から呼ぶ。
"""

import json
import os
import shutil
import subprocess
import sys

SETTINGS = os.path.expanduser("~/.claude/settings.json")
BIN = "$HOME/.local/share/mise/installs/github-sahenjp-mekiki/latest/mekiki"


def install_hook():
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


def install_mcp():
    claude = shutil.which("claude")
    if not claude:
        return "skipped (claude が無い。mise bootstrap tools のあとにもう一度)"
    if subprocess.run([claude, "mcp", "get", "mekiki"], capture_output=True).returncode == 0:
        return "already installed"
    subprocess.run(
        [claude, "mcp", "add", "-s", "user", "mekiki", "--", os.path.expandvars(BIN), "mcp"],
        check=True,
        capture_output=True,
    )
    return "installed"


def main():
    if sys.argv[1:] != ["--install"]:
        print("usage: claude-mekiki.py --install", file=sys.stderr)
        return 2
    print("claude-mekiki: hook", install_hook())
    print("claude-mekiki: mcp", install_mcp())
    return 0


if __name__ == "__main__":
    sys.exit(main())
