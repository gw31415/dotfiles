#!/usr/bin/env python3
"""Claude Code の macOS サンドボックスで、プロジェクト内への Git リポジトリの
クローン・作成を許可する (sandbox.allowNewRepositories、Claude Code 2.1.346 以降)。

`--install` で ~/.claude/settings.json にこの設定を足す (ほかの設定はそのまま)。
settings.json は dotfiles の外 (権限の設定などを含む) なので、足すのはこのキーだけ。
サンドボックス自体の有効化 (sandbox.enabled) はここでは触らない。
"""

import json
import os
import sys

SETTINGS = os.path.expanduser("~/.claude/settings.json")


def install():
    try:
        with open(SETTINGS) as f:
            cfg = json.load(f)
    except FileNotFoundError:
        cfg = {}
    sandbox = cfg.setdefault("sandbox", {})
    if not isinstance(sandbox, dict):
        print("claude-sandbox: sandbox がオブジェクトでないので触らない", file=sys.stderr)
        return 1
    if sandbox.get("allowNewRepositories") is True:
        print("claude-sandbox: already installed")
        return 0
    sandbox["allowNewRepositories"] = True
    os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
    tmp = SETTINGS + ".tmp"
    with open(tmp, "w") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, SETTINGS)
    print("claude-sandbox: installed")
    return 0


def main():
    if sys.argv[1:] == ["--install"]:
        return install()
    print("usage: claude-sandbox.py --install", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
