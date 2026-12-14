"""配布するファイルを HEAD と照合する。ignore や index の状態に依存しない。"""
from hashlib import sha1, sha256
import os
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]


def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", ROOT, *args], text=True).rstrip("\n")


def reviewed(path, *, each=False):
    if path.resolve() != path:
        raise ValueError(f"linked source: {path}")
    entries = git("ls-tree", "-rz", "HEAD", "--", path.relative_to(ROOT))
    if not entries:
        raise ValueError(f"untracked: {path}")
    files = []
    for line in entries.rstrip("\0").split("\0"):
        info, name = line.split("\t", 1)
        mode, kind, oid = info.split()
        child = ROOT / name
        if kind != "blob" or child.parent.resolve() != child.parent:
            raise ValueError(child)
        if mode == "120000":
            if name != "config/amacskk/kana-rule.conf" or str(child.readlink()) != "../../files/kana-rule.conf":
                raise ValueError(child)
            reviewed(ROOT / "files/kana-rule.conf")
            data = os.readlink(bytes(child))
        else:
            if child.is_symlink() or not child.is_file():
                raise ValueError(child)
            data = child.read_bytes()
        digest = sha1() if len(oid) == 40 else sha256()
        digest.update(f"blob {len(data)}\0".encode())
        digest.update(data)
        if digest.hexdigest() != oid:
            raise ValueError(f"changed: {child}")
        files.append(child)
    if path.is_dir() and not each:
        expected = set(files) | {p for f in files for p in f.parents if path in p.parents}
        extra = set(path.rglob("*")) - expected
        if extra:
            raise ValueError(f"unmanaged: {min(extra)}")
    return files
