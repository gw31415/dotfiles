#!/usr/bin/python3 -I
"""OCI の mise ツールを自動検出し、復元できる未使用 CLI を休眠させる。"""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import tomllib

HOME = Path.home()
CONFIG = HOME / ".config/mise"
INSTALLS = HOME / ".local/share/mise/installs"
BIN = HOME / ".local/bin"
STATE = HOME / ".local/state/mise/oci-commands.json"
SELF = Path(__file__).resolve()
# コマンドの取得・認証、ログインと自動化を支える基盤。依存する CLI の
# 実行履歴だけからは、次に必要な処理系・インストーラを推定できない。
BASE = set("fish gh jq ssh tssh go node python python3 ruby rust cargo rustup uv pnpm aube cargo-binstall mbx usage".split())
MISE = ["/usr/local/bin/mise", "-C", str(CONFIG)]


def active(root):
    # シェルやスクリプトから起動した場合も含める。判定不能なら保留。
    prefix = os.fsencode(root) + b"/"
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            if proc.stat().st_uid != os.getuid():
                continue
            if prefix in (proc / "cmdline").read_bytes():
                return True
            try:
                for name in ("exe", "cwd"):
                    if os.fsencode((proc / name).readlink()).startswith(prefix):
                        return True
                if prefix in (proc / "maps").read_bytes():
                    return True
            except PermissionError:
                # systemd や gpg-agent は同じ UID でも maps を公開しない。
                if (proc / "comm").read_text().strip() not in {"systemd", "(sd-pam)", "gpg-agent"}:
                    return True
        except (FileNotFoundError, ProcessLookupError):
            continue
        except OSError:
            return True
    return False


def idle(root, paths, cutoff):
    if root.is_symlink() or not root.is_dir():
        return False
    if root.stat().st_ctime >= cutoff:
        return False
    for path in paths:
        if not path.resolve().is_relative_to(root) or not os.access(path, os.X_OK):
            return False
        st = path.stat()
        if max(st.st_atime, st.st_mtime, st.st_ctime) >= cutoff:
            return False
    return not active(root)


def which(name):
    return Path(subprocess.check_output(MISE + ["which", name], text=True).strip())


def sources():
    # 値は照合するだけ。環境変数の値、起動引数等を記録しない。
    refs = set(BASE)
    text = []
    for file in (CONFIG / "config.toml", CONFIG / "config.oci.toml"):
        cfg = tomllib.loads(file.read_text())
        for key in ("wrappers", "tasks", "bootstrap", "env"):
            text.append(json.dumps(cfg.get(key, {})))
        for spec in cfg.get("tools", {}).values():
            for item in spec if isinstance(spec, list) else [spec]:
                if isinstance(item, dict):
                    needs = item.get("depends", [])
                    refs.update([needs] if isinstance(needs, str) else needs)
    # 別のプロジェクトで明示的に固定されたツールと依存はそちらの管理を優先。
    tracked = subprocess.check_output(MISE + ["config", "ls", "--tracked-configs"], text=True)
    for filename in tracked.splitlines():
        file = Path(filename).expanduser()
        if (file.parent == CONFIG or not file.is_relative_to(HOME)
                or not file.is_file() or file.stat().st_size > 1048576):
            continue
        if file.name == ".tool-versions":
            refs.update(line.split()[0] for line in file.read_text().splitlines() if line.strip())
        elif file.suffix == ".toml" and "mise" in file.name:
            data = tomllib.loads(file.read_text())
            refs.update(data.get("tools", {}))
            text.append(json.dumps(data.get("tasks", {})))
    for path in (CONFIG / "config/fish/conf.d").glob("*.fish"):
        text.extend(line for line in path.read_text().splitlines() if not line.lstrip().startswith(("#","abbr ")))
    for path in (CONFIG / "config/kakehashi/kakehashi.toml", CONFIG / "config/git/config",
                 CONFIG / "files/agent-space", CONFIG / "files/rsplug-gh",
                 CONFIG / "oci/glm-hub/run", CONFIG / "oci/openusage/run"):
        if path.is_file():
            text.append(path.read_text())
    for folder in (HOME / ".config/systemd/user", Path("/etc/systemd/system"),
                   Path("/etc/systemd/user"), Path("/etc/cron.d")):
        if not folder.is_dir():
            continue
        for path in folder.rglob("*"):
            if path.is_file() and (path.suffix in (".service", ".conf") or folder.name == "cron.d"):
                try:
                    text.append(path.read_text(errors="replace"))
                except PermissionError:
                    if folder.is_relative_to(HOME):
                        raise
    # systemd から間接実行するスクリプトも対象に含める。
    for unit in list(text):
        for arg in re.findall(r"(?<!\S)/[^\s\"']+", unit):
            script = Path(arg)
            if (script.is_relative_to(HOME) and ".." not in script.parts and script.is_file()
                    and script.stat().st_size <= 256000 and os.access(script, os.X_OK)
                    and not script.is_relative_to(INSTALLS) and not script.is_symlink()):
                with script.open("rb") as f:
                    if f.read(2) == b"#!":
                        text.append(f.read().decode(errors="replace"))
    refs.update(re.findall(r"[A-Za-z0-9_][A-Za-z0-9_.+-]*", "\n".join(text)))
    return refs


def bins(root, directories):
    return sorted(p for folder in directories if folder.is_relative_to(root)
                  and folder.resolve().is_relative_to(root) and folder.is_dir()
                  for p in folder.iterdir() if not p.name.startswith(".")
                  and p.is_file() and os.access(p, os.X_OK))


def interpreters(paths):
    # 依存関係を調べる処理自体で最終アクセス日を延ばさない。
    refs = set()
    for path in paths:
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOATIME)
            with os.fdopen(fd, "rb", buffering=0) as f:
                head = f.read(256)
        except OSError:
            continue
        if head.startswith(b"#!"):
            line = head.split(b"\n", 1)[0].decode(errors="replace")
            refs.update(re.findall(r"[A-Za-z0-9_][A-Za-z0-9_.+-]*", line))
    return refs


def available(name):
    p = BIN / name
    return not os.path.lexists(p) or (p.is_symlink() and p.readlink() == SELF)


def save(commands):
    with tempfile.NamedTemporaryFile(dir=STATE.parent, mode="w", delete=False) as f:
        json.dump(commands, f, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, STATE)


def load():
    entries = json.loads(STATE.read_text()) if STATE.exists() else {}
    if any(not name or name in (".","..",SELF.name) or "/" in name or not isinstance(key, str)
           for name, key in entries.items()):
        raise ValueError("復元用コマンド索引が不正です")
    return entries


def reconcile(commands, current, apply):
    # 設定から消えた道具の入口を残さない。自分以外のリンクには触れない。
    for name, key in list(commands.items()):
        if key not in current:
            if apply and available(name):
                (BIN / name).unlink(missing_ok=True)
            del commands[name]
        elif apply and not os.path.lexists(BIN / name):
            (BIN / name).symlink_to(SELF)
    if apply and commands != load():
        save(commands)


def restorable(path):
    shim = INSTALLS.parent / "shims" / path.name
    return (shim.is_file() and shim.samefile(MISE[0])
            and which(path.name).resolve() == path.resolve())


def protect(key, names, refs):
    return bool({key, key.split(":")[-1], *names} & refs)


def inventory():
    return json.loads(subprocess.check_output(MISE + ["ls", "--current", "--json"]))


def tidy(apply, report=False):
    current = inventory()
    installed = json.loads(subprocess.check_output(MISE + ["ls", "--installed", "--json"]))
    dirs = [Path(p) for p in subprocess.check_output(MISE + ["bin-paths"], text=True).splitlines()]
    commands = load()
    refs = sources()
    reconcile(commands, current, apply)
    owners = {}
    entries = {}
    for key, rows in current.items():
        if len(rows) != 1 or not rows[0]["installed"]:
            continue
        root = Path(rows[0]["install_path"])
        paths = bins(root, dirs)
        entries[key] = root, paths
        refs.update(interpreters(paths))
        for path in paths:
            owners.setdefault(path.name, set()).add(key)
    for name, key in commands.items():
        owners.setdefault(name, set()).add(key)

    for key, rows in current.items():
        names = [n for n, owner in commands.items() if owner == key]
        if key not in entries:
            if report:
                print("休眠中" if names and len(rows) == 1 else "未導入・複数指定", key)
            if names and len(rows) == 1 and protect(key, names, refs) and not rows[0]["installed"]:
                print("依存先を復元", key)
                if apply:
                    install(key)
            continue
        row = rows[0]
        root, paths = entries[key]
        names = [p.name for p in paths]
        cutoff = time.time() - (30 if key == "ffmpeg" else 14) * 86400
        if protect(key, names, refs):
            reason = "依存・常駐"
        elif (root.parent.parent != INSTALLS or root.resolve() != root or
              not row.get("active") or len(installed.get(key, [])) != 1 or
              not paths or len(names) != len(set(names))):
            reason = "専用の実行先なし"
        elif any(len(owners[n]) > 1 or not available(n) or n == SELF.name for n in names):
            reason = "名前の競合"
        elif not idle(root, paths, cutoff):
            reason = "使用中・猶予中・判定保留"
        else:
            reason = "休眠対象"
        if report or reason == "休眠対象":
            print(reason, key, flush=True)
        if not apply or reason != "休眠対象":
            continue
        if any(not restorable(p) for p in paths):
            print("実行先が一致しないため保留", key)
            continue
        # 停止・再起動をまたいでも復元できるよう、索引、入口、本体の順に更新。
        commands.update(dict.fromkeys(names, key))
        save(commands)
        for name in names:
            if not os.path.lexists(BIN / name):
                (BIN / name).symlink_to(SELF)
        if (all(available(n) and (BIN / n).exists() for n in names)
                and inventory().get(key) == rows and idle(root, paths, cutoff)):
            subprocess.run(MISE + ["uninstall", "-y", key + "@" + row["version"]], check=True)


def install(key):
    subprocess.run(MISE + ["install", "-y", key], check=True, stdout=sys.stderr)


def restore(name):
    key = load().get(name)
    current = inventory()
    if not key or key not in current:
        raise SystemExit("mise の設定から外れたコマンドです")
    if not any(row["installed"] for row in current[key]):
        install(key)
    target = which(name).resolve()
    if not any(target.is_relative_to(Path(row["install_path"])) for row in inventory()[key]):
        raise SystemExit("mise の実行先が変更されました")
    # shim から起動し、バックエンド固有の環境設定も反映する。
    shim = INSTALLS.parent / "shims" / name
    if not shim.is_file() or not shim.samefile(MISE[0]):
        raise SystemExit("mise の shim がありません")
    os.execv(shim, [str(shim), *sys.argv[1:]])


def main():
    name = Path(sys.argv[0]).name
    STATE.parent.mkdir(parents=True, exist_ok=True)
    BIN.mkdir(parents=True, exist_ok=True)
    timer = name == SELF.name and sys.argv[1:] == ["--timer"]
    if timer:
        result = subprocess.run([HOME / ".local/libexec/dotfiles/dotops", "disk-tidy"])
    with open(STATE.with_name("oci-tools.lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if name != SELF.name:
            restore(name)
        elif timer:
            tidy(True)
            return result.returncode
        elif sys.argv[1:] in (["--dry-run"], ["--apply"], ["--report"]):
            tidy(sys.argv[1] == "--apply", sys.argv[1] == "--report")
        else:
            raise SystemExit("tool.py --dry-run | --apply | --timer | --report")


if __name__ == "__main__":
    sys.exit(main())
