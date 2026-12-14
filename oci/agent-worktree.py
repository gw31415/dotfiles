"""OCI 専用。ジョブ台帳の実行係が編集ごとに作業ディレクトリを分ける。"""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


def git(repo, *args, check=True):
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=check, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )


def run(args):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", args.job):
        raise ValueError("ジョブ ID が不正")
    root = args.root.absolute()
    info = root.lstat()
    if root != root.resolve(strict=True) or not stat.S_ISDIR(info.st_mode):
        raise ValueError("実体のある専用ディレクトリが必要")
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("専用ディレクトリは実行係の所有、権限 0700 が必要")
    repo = args.repo.resolve(strict=True)
    common = git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.strip()
    target = root / args.job
    receipt = root / (args.job + ".json")
    with (root / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.action == "create":
            if target.exists() or target.is_symlink() or receipt.exists() or receipt.is_symlink():
                raise ValueError("既存のジョブ・ディレクトリは上書きしない")
            if not re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", args.ref):
                raise ValueError("基準は完全なコミット SHA で指定する")
            if git(repo, "cat-file", "-t", args.ref).stdout.strip() != "commit":
                raise ValueError("基準はコミットでなければならない")
            git(repo, "worktree", "add", "--detach", "--", str(target), args.ref)
            linked = git(target, "rev-parse", "--absolute-git-dir").stdout.strip()
            with receipt.open("x") as output:
                json.dump({"common": common, "linked": linked}, output)
        else:
            # 呼出側はワーカー停止を先に確認する。Git のチェックだけでは同時編集を止められない。
            if target.resolve(strict=True) != target or receipt.is_symlink():
                raise ValueError("ジョブの実体を確認できない")
            info = json.loads(receipt.read_text())
            actual_common = git(target, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.strip()
            linked = git(target, "rev-parse", "--absolute-git-dir").stdout.strip()
            if info != {"common": common, "linked": linked} or common != actual_common or linked == common:
                raise ValueError("この実行係が作った linked worktree ではない")
            if git(target, "status", "--porcelain=v1", "--untracked-files=all", "--ignored", "--ignore-submodules=none").stdout:
                raise ValueError("未保存・未追跡・ignore ファイルがあるため保持")
            if args.ref not in {"refs/heads/main", "refs/remotes/origin/main"}:
                raise ValueError("取り込み先は main の参照で指定する")
            retained = git(repo, "rev-parse", "--verify", args.ref + "^{commit}").stdout.strip()
            head = git(target, "rev-parse", "HEAD").stdout.strip()
            if git(repo, "merge-base", "--is-ancestor", head, retained, check=False).returncode:
                raise ValueError("HEAD が main に含まれないため保持")
            git(repo, "worktree", "remove", "--", str(target))
            receipt.unlink()
        print(json.dumps({"job": args.job, "path": str(target), "action": args.action}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("create", "finish"))
    parser.add_argument("repo", type=Path)
    parser.add_argument("root", type=Path)
    parser.add_argument("job")
    parser.add_argument("ref")
    try:
        run(parser.parse_args())
    except (OSError, ValueError, subprocess.CalledProcessError) as err:
        print("拒否:", getattr(err, "stderr", None) or err, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
