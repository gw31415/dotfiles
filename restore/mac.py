"""Mac の復元。対象を限定し、mise bootstrap のフックは実行しない。"""
import os
from pathlib import Path
import subprocess
import sys
import tomllib

HOME = Path.home()
ROOT = Path(__file__).resolve().parents[1]
# 配置先で選択する。リンク元と配置方法は mise の宣言を使う。
GROUPS = {
    "base": (".zshenv", ".zshrc", ".config/fd/ignore", ".config/freeze", ".config/lazygit"),
    "fish": (".config/fish/conf.d", ".config/fish/functions", ".config/fish/themes",
             ".config/fish/pez.toml", ".config/fish/pez-lock.toml", ".config/fish/completions"),
    "editor": (".config/nvim", ".config/kakehashi"),
    "desktop": (".config/ghostty", ".config/audiorouter", ".config/amacskk"),
}
TOOLS = ("fd", "fzf", "ripgrep", "jq", "bat", "gh", "lazygit", "go", "node",
         "github:atusy/kakehashi", "github:tetzng/pez", "github:gw31415/rsplug.nvim", "aqua:neovim")


def read(name):
    return tomllib.loads((ROOT / name).read_text())


def links(phase):
    entries = read("config.toml")["dotfiles"] | read("config.macos.toml")["dotfiles"]
    for rel in GROUPS[phase]:
        spec = entries["~/" + rel]
        src = ROOT / spec["source"]
        dest = HOME / rel
        if not src.resolve(strict=True).is_relative_to(ROOT):
            sys.exit(f"outside checkout: {src}")
        # OrbStack 等が生成する補完はホームに残す。OCI の配置方法には影響しない。
        if spec["mode"] == "symlink" and rel != ".config/fish/completions":
            yield src, dest
        elif spec["mode"] == "symlink-each" or rel == ".config/fish/completions":
            # 作業中のファイルや生成物を取り込まない。
            files = subprocess.check_output(
                ["git", "-C", ROOT, "ls-files", "-z", "--", spec["source"]], text=True
            ).strip("\0").split("\0")
            for name in files:
                child = ROOT / name
                if child.parent != src or child.is_symlink() or not child.is_file():
                    sys.exit(f"unexpected source: {child}")
                if not child.name.startswith("."):
                    yield child, dest / child.name
        else:
            sys.exit(f"unknown mode: {rel}")


def deploy(action, phase):
    if phase == "fish" and not os.access("/opt/homebrew/bin/fish", os.X_OK):
        sys.exit("install Homebrew fish first")
    if phase == "editor" and not (HOME / ".cache/rsplug/init.lua").is_file():
        sys.exit("generate rsplug init.lua first (see README)")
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


def tools(action, names):
    lock = read("mise.lock")["tools"]
    for name in names:
        version, = lock[name]
        artifact = version["platforms.macos-arm64"]
        if not artifact.get("url") or not artifact.get("checksum"):
            sys.exit(f"missing locked artifact: {name}")
        print(name, version["version"], flush=True)
    if action == "plan":
        subprocess.run(["mise", "install", "--dry-run", "--locked", *names], check=True,
                       env=dict(os.environ, MISE_OFFLINE="1"))
    if action == "apply":
        subprocess.run(["mise", "install", "--locked", *names], check=True)
    if action != "plan":
        for name in names:
            path = subprocess.check_output(["mise", "where", name], text=True,
                                           env=dict(os.environ, MISE_OFFLINE="1")).strip()
            if Path(path).name != lock[name][0]["version"]:
                sys.exit(f"unexpected version: {name} {path}")


if __name__ == "__main__":
    action, phase = sys.argv[1:]
    if ROOT != HOME.resolve() / ".config/mise" or action not in {"plan", "check", "apply"}:
        sys.exit("use ./bootstrap in the permanent checkout")
    tools("check", ["python"])
    if phase == "tools":
        tools(action, TOOLS)
    elif phase != "python":
        deploy(action, phase)
