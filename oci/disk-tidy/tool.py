#!/usr/bin/python3 -I
"""OCI の単発 CLI だけを休眠させる。設定と lock は残す。"""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import time

HOME = Path.home()
CONFIG = HOME / ".config/mise"
INSTALLS = HOME / ".local/share/mise/installs"
TOOLS = {
    "vhs": ("vhs",),
    "aqua:charmbracelet/freeze": ("freeze",),
    "yt-dlp": ("yt-dlp",),
    "pipx:litecli": ("litecli",),
    "pipx:asciinema": ("asciinema",),
    "ffmpeg": ("ffmpeg", "ffplay", "ffprobe"),
}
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


def tidy(apply):
    # 同じ版の別 backend が残っている場合は uninstall の対象が曖昧。
    tools = json.loads(subprocess.check_output(MISE + ["ls", "--installed", "--json"]))
    for tool, names in TOOLS.items():
        rows = tools.get(tool, [])
        if len(rows) != 1 or not rows[0].get("active"):
            continue
        row = rows[0]
        root = Path(row["install_path"])
        if root.parent.parent != INSTALLS or root.resolve() != root:
            continue
        if not all((HOME / ".local/bin" / n).resolve() == Path(__file__).resolve() for n in names):
            continue
        days = 30 if tool == "ffmpeg" else 14
        if idle(root, [which(n) for n in names], time.time() - days * 86400):
            spec = tool + "@" + row["version"]
            print("休眠対象", spec, flush=True)
            if apply:
                subprocess.run(MISE + ["uninstall", "-y", spec], check=True)


def main():
    name = Path(sys.argv[0]).name
    tool = next((k for k, names in TOOLS.items() if name in names), None)
    with open(HOME / ".local/state/mise/oci-tools.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if tool:
            # インストールは信頼するグローバル設定で行い、実行時の作業場所は変えない。
            if subprocess.run(MISE + ["which", name], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL).returncode:
                subprocess.run(MISE + ["install", "-y", tool], check=True, stdout=sys.stderr)
            target = which(name)
            if not target.resolve().is_relative_to(INSTALLS) or target.samefile(__file__):
                raise RuntimeError("mise の実行先を確認できません")
            os.execv(target, [str(target), *sys.argv[1:]])
        if sys.argv[1:] == ["--timer"]:
            result = subprocess.run([HOME / ".local/libexec/dotfiles/dotops", "disk-tidy"])
            tidy(True)
            return result.returncode
        if sys.argv[1:] not in (["--apply"], ["--dry-run"]):
            raise SystemExit("tool.py --dry-run | --apply | --timer")
        tidy(sys.argv[1] == "--apply")


if __name__ == "__main__":
    sys.exit(main())
