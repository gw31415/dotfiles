"""GitHub Actions の失敗一覧だけを OCI に取得する。"""
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

OWNER = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})")
REPO = re.compile(r"[A-Za-z0-9_.-]{1,100}")
LIMIT = 200
PAGE_SIZE = 100
REPO_URL = "https://api.github.com/repos/"


def normalize(data, owner):
    if not isinstance(data, list) or len(data) >= LIMIT:
        raise ValueError("incomplete issue search")
    result = set()
    for row in data:
        if not isinstance(row, dict):
            raise ValueError("invalid issue search result")
        url = row.get("repository_url")
        if not isinstance(url, str) or not url.startswith(REPO_URL):
            raise ValueError("invalid repository URL")
        repo = url.removeprefix(REPO_URL)
        number = row.get("number")
        if not isinstance(repo, str) or type(number) is not int or not 0 < number < 2**63:
            raise ValueError("invalid issue identity")
        org, slash, name = repo.partition("/")
        if not slash or org.lower() != owner.lower() or not REPO.fullmatch(name) or name in (".", ".."):
            raise ValueError("unexpected issue owner or repository")
        result.add((repo.lower(), number))
    return [{"repository": repo, "number": number} for repo, number in sorted(result)]


def search(state, owner):
    items, total = [], None
    for page in (1, 2):
        query = subprocess.run(
            ["gh", "api", "--hostname", "github.com", "--method", "GET", "search/issues",
             "-f", f"q=user:{owner} is:issue is:open label:job-failure",
             "-F", f"per_page={PAGE_SIZE}", "-F", f"page={page}", "--jq",
             "{total_count,incomplete_results,items:[.items[]|{number,repository_url}]}"],
            check=True, cwd=state, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=15, env={
                **os.environ, "GH_HOST": "github.com", "GH_PROMPT_DISABLED": "1",
            },
        )
        envelope = json.loads(query.stdout)
        if not isinstance(envelope, dict) or envelope.get("incomplete_results") is not False:
            raise ValueError("incomplete issue search")
        count, rows = envelope.get("total_count"), envelope.get("items")
        if (type(count) is not int or not 0 <= count < LIMIT
                or total not in (None, count) or not isinstance(rows, list)
                or len(rows) != min(PAGE_SIZE, count - len(items))):
            raise ValueError("inconsistent issue search")
        total = count
        items.extend(rows)
        if len(items) == total:
            result = normalize(items, owner)
            if len(result) != total:
                raise ValueError("duplicate issues in search")
            return result
    raise ValueError("incomplete issue search")


def refresh(state, owner):
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    meta = state.lstat()
    if (not stat.S_ISDIR(meta.st_mode) or stat.S_IMODE(meta.st_mode) != 0o700
            or meta.st_uid != os.geteuid()):
        raise ValueError("intake state is not a private owned directory")

    fd = os.open(state / ".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        issues = search(state, owner)
        # 旧 dispatcher の作業ディレクトリには触らず、新しい一覧だけを原子的に置く。
        with tempfile.NamedTemporaryFile("w", dir=state, delete=False, encoding="utf-8") as staged:
            draft = Path(staged.name)
            try:
                json.dump({"schema": 1, "open_issues": issues}, staged, indent=2)
                staged.write("\n")
                staged.flush()
                os.fsync(staged.fileno())
                os.replace(draft, state / "open.json")
            finally:
                draft.unlink(missing_ok=True)
        return len(issues)


def main():
    os.umask(0o077)
    owner = os.environ.get("JOB_FAILURE_OWNER", "gw31415")
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    try:
        if not OWNER.fullmatch(owner) or not state.is_absolute():
            raise ValueError("invalid intake configuration")
        count = refresh(state / "job-failure-intake", owner)
    except (OSError, ValueError, subprocess.SubprocessError):
        print("job-failure: 失敗一覧の取得を中止。前回の一覧は変更していません", file=sys.stderr)
        return 1
    print(f"job-failure: 取得した未解決の失敗 {count} 件（ローカル一覧のみ更新）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
