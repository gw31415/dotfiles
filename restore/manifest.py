"""停止したツリーをリンクを辿らず照合する。出力は非公開で扱う。"""
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import stat
import subprocess
import sys


def metadata(path):
    if sys.platform == "darwin":
        attrs = subprocess.check_output(["/usr/bin/xattr", "-slx", path])
        acl = subprocess.check_output(["/bin/ls", "-lde", path]).partition(b"\n")[2]
        return [sha256(attrs).hexdigest(), sha256(acl).hexdigest()]
    return {key: sha256(os.getxattr(path, key, follow_symlinks=False)).hexdigest()
            for key in sorted(os.listxattr(path, follow_symlinks=False))}


def records(root, path, *, attributes=True):
    info = path.lstat()
    mode = info.st_mode
    row = [str(path.relative_to(root)), mode, info.st_uid, info.st_gid]
    if attributes:
        row.extend([getattr(info, "st_flags", 0), metadata(path)])
    if stat.S_ISLNK(mode):
        row.append(os.readlink(path))
    elif stat.S_ISREG(mode):
        with path.open("rb") as file:
            row.append(file_digest(file, "sha256").hexdigest())
    elif not stat.S_ISDIR(mode):
        raise ValueError(f"unclassified: {path}")
    yield (json.dumps(row, ensure_ascii=True) + "\n").encode()
    if stat.S_ISDIR(mode):
        for child in sorted(path.iterdir()):
            yield from records(root, child, attributes=attributes)


if __name__ == "__main__":
    root = Path(sys.argv[1])
    if len(sys.argv) != 2 or not root.is_absolute() or root.resolve() != root or not root.is_dir():
        sys.exit("specify one absolute physical directory")
    for record in records(root, root):
        sys.stdout.buffer.write(record)
