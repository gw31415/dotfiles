"""Mac の復元。対象を限定し、mise bootstrap のフックは実行しない。"""
from hashlib import file_digest, sha256
import os
from pathlib import Path
from runpy import run_path
import subprocess
import sys
import tempfile
import tomllib

# 照合済みのファイルを直接読む。検索パスや既存の bytecode に依存しない。
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
records = run_path(str(HERE / "manifest.py"))["records"]
source = run_path(str(HERE / "source.py"))
reviewed, git = source["reviewed"], source["git"]

HOME = Path.home()
DATA = HOME / ".local/share/mise"
PHASES = {}
for line in (ROOT / "restore/phases").read_text().splitlines():
    phase, dependency, *targets = line.split()
    PHASES[phase] = dependency, targets
TOOLS = {s.split("=")[0]: s.split("=")[-1] for s in PHASES["tools"][1]}


def mode_for(rel, spec):
    # 復元では読んだファイルだけを張るため、ディレクトリごとの completions も 1 件ずつにする
    # (config.toml の symlink とは違う。復元は mise bootstrap を使わない)。
    return "symlink-each" if rel == ".config/fish/completions" else spec["mode"]


def read(name):
    return tomllib.loads((ROOT / name).read_text())


def links(phase):
    entries = read("config.toml")["dotfiles"] | read("config.macos.toml")["dotfiles"]
    for rel in PHASES[phase][1]:
        spec = entries["~/" + rel]
        src = ROOT / spec["source"]
        dest = HOME / rel
        mode = mode_for(rel, spec)
        files = reviewed(src, each=mode == "symlink-each")
        if mode == "symlink":
            yield src, dest
        elif mode == "symlink-each":
            for child in files:
                if child.parent != src or child.is_symlink() or not child.is_file():
                    sys.exit(f"unexpected source: {child}")
                if not child.name.startswith("."):
                    yield child, dest / child.name
        else:
            sys.exit(f"unknown mode: {rel}")


def deploy(action, phase):
    if phase == "fish" and not os.access("/opt/homebrew/bin/fish", os.X_OK):
        sys.exit("install Homebrew fish first")
    pending = []
    conflicts = []
    for src, dest in links(phase):
        for parent in reversed(dest.relative_to(HOME).parents):
            path = HOME / parent
            if path.is_symlink() or (path.exists() and not path.is_dir()):
                conflicts.append(path)
                break
        else:
            if dest.is_symlink() and dest.readlink() == src:
                print("ok", dest)
            elif dest.is_symlink() or dest.exists():
                conflicts.append(dest)
            else:
                print("link", dest, "->", src)
                pending.append((src, dest))
    if conflicts:
        sys.exit("conflict: " + ", ".join(map(str, conflicts)))
    if action == "apply":
        for src, dest in pending:
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.symlink_to(src)
    elif action == "check" and pending:
        sys.exit("missing links")


def locked(name, spec, row):
    requested = spec if isinstance(spec, str) else spec["version"]
    version = row["version"]
    numeric = requested[0].isdigit()
    matches = version == requested or (requested.count(".") < 2 and version.startswith(requested + "."))
    if requested not in row["specifiers"] or (numeric and not matches):
        sys.exit(f"lock drift: {name} {requested} -> {version}")
    if name in TOOLS or name == "python":
        artifact = row["platforms.macos-arm64"]
        if not artifact.get("url") or not artifact.get("checksum"):
            sys.exit(f"missing locked artifact: {name}")
    return version


def resolve(*args):
    return Path(subprocess.check_output([MISE, *args], text=True,
                                        env=dict(os.environ, MISE_OFFLINE="1")).strip())


def executable(path):
    return path.is_file() and os.access(path, os.X_OK)


MISE = Path("/opt/homebrew/bin/mise")
RECEIPT = DATA / ".dotfiles-installed"


def fingerprint():
    digest = sha256()
    for entry in sorted(DATA.iterdir()):
        if entry != RECEIPT:
            for line in records(DATA, entry, attributes=False):
                digest.update(line)
    return digest.hexdigest()


def verify(name, binary, version):
    prefix = resolve("where", name)
    path = resolve("which", binary)
    shim = DATA / "shims" / binary
    if (prefix.parent.parent != DATA / "installs" or prefix.name != version
            or prefix.resolve() != prefix or not executable(path)
            or not path.resolve().is_relative_to(prefix)
            or not shim.is_symlink() or not shim.samefile(MISE)):
        sys.exit(f"incomplete installation: {name} {path} (see README)")
    print("ok", name, path)
    return path


def tool_receipt(paths):
    digest = sha256()
    for path in [ROOT / "mise.lock", ROOT / "mise.macos.lock", *paths.values()]:
        with path.open("rb") as file:
            digest.update(bytes(path) + b"\0" + file_digest(file, "sha256").digest())
    return "tools " + digest.hexdigest()


def save_receipt(state, python):
    if git("hash-object", "--no-filters", python.resolve()) != python_oid:
        sys.exit("unexpected Python executable")
    with RECEIPT.open("x") as file:
        file.write(f"{state} {python_oid}\n")


def tools(action, python):
    lock = read("mise.lock")["tools"]
    specs = read("config.toml")["tools"]
    versions = {n: locked(n, specs[n], lock[n][0]) for n in TOOLS}
    # Python だけの初期状態から一度だけ導入する。中断後や外部の変更は引き継がない。
    receipt, _ = RECEIPT.read_text().rstrip("\n").rsplit(" ", 1)
    install = receipt.startswith("python ")
    if install:
        if action != "apply":
            sys.exit("run apply tools first")
        if receipt != "python " + fingerprint():
            sys.exit("changed or interrupted mise tree (see README)")
        RECEIPT.unlink()
        subprocess.run([MISE, "install", "--locked", *TOOLS], check=True)
        run("check", "python")
    paths = {binary: verify(name, binary, versions[name]) for name, binary in TOOLS.items()}
    current = tool_receipt(paths)
    if install:
        save_receipt(current, python)
    elif receipt != current:
        sys.exit("changed tool executable or lock (see README)")
    return paths


def generate(action, paths):
    inputs = [p for rel in PHASES["generate"][1] for p in reviewed(ROOT / rel)]
    cache = HOME / ".cache/rsplug"
    if cache.parent.resolve() != cache.parent:
        sys.exit(f"conflict: {cache.parent}")
    create = action == "apply" and not cache.is_symlink() and not cache.exists()
    if create:
        cache.parent.mkdir(exist_ok=True)
        # rsplug は HOME 以下に生成する。絶対パスを変えず検査後にリンクで公開する。
        stage = Path(tempfile.mkdtemp(prefix=".dotfiles-rsplug-", dir=cache.parent))
        output = stage / ".cache/rsplug"
        binaries = stage / "bin"
        binaries.mkdir()
        for binary, path in paths.items():
            (binaries / binary).symlink_to(path)
        print("stage", stage, flush=True)
        subprocess.run(["/bin/sh", ROOT / "files/rsplug-gh", "-i", str(ROOT / "config/nvim_rsplug/*.toml")],
                       cwd=stage, env=dict(os.environ, HOME=str(stage), GH_CONFIG_DIR=str(HOME / ".config/gh"),
                                           PATH=f"{binaries}:{os.environ['PATH']}"), check=True)
    else:
        if not cache.is_symlink():
            sys.exit(f"missing or unmanaged: {cache}")
        output = cache.readlink()
        stage = output.parent.parent
        if (stage.parent != cache.parent or not stage.name.startswith(".dotfiles-rsplug-")
                or output != stage / ".cache/rsplug"):
            sys.exit(f"conflict: {cache}")
    init = output / "init.lua"
    stamp = output / ".dotfiles-generated"
    if (output.resolve() != output or stamp.is_symlink() or not init.is_file()
            or not init.resolve().is_relative_to(output)
            or not init.read_bytes().startswith(b"-- Auto generated by rsplug\n")
            or b"vim.g.rsplug_loaded = true" not in init.read_bytes()):
        sys.exit(f"missing rsplug output: {init}")
    digest = sha256()
    for path in [*inputs, init]:
        name = path.relative_to(ROOT) if path != init else Path("init.lua")
        digest.update(bytes(name) + b"\0" + sha256(path.read_bytes()).digest())
    if create:
        with stamp.open("x") as file:
            file.write(digest.hexdigest())
        cache.symlink_to(output)
    if not stamp.is_file() or stamp.read_text() != digest.hexdigest():
        sys.exit("missing or stale rsplug receipt: review cache before generation")


def run(action, phase, fresh=False):
    if phase == "profile":
        return  # bootstrap で検査済み
    paths = run("check", PHASES[phase][0])
    if phase == "python":
        version = locked("python", read("config.toml")["tools"]["python"],
                         read("mise.lock")["tools"]["python"][0])
        python = verify("python", "python3", version)
        if version != ".".join(map(str, sys.version_info[:3])):
            sys.exit("check Python version and shim")
        if fresh:
            save_receipt("python " + fingerprint(), python)
        return python
    elif phase == "tools":
        return tools(action, paths)
    elif phase == "generate":
        generate(action, paths)
    else:
        deploy(action, phase)


if __name__ == "__main__":
    action, phase, fresh, python_oid = sys.argv[1:]
    if ROOT != HOME.resolve() / ".config/mise" or action not in {"check", "apply"}:
        sys.exit("use ./bootstrap in the permanent checkout")
    run(action, phase, fresh == "yes")
