"""共有スキルのローカル検査と明示的なアダプター。外部の同期状態は読まない。"""
import argparse
import json
from pathlib import Path
import re
import shlex
import sys

ROOT = Path(__file__).resolve().parents[1]


def require(condition, message):
    if not condition:
        sys.exit(str(message))


def manifest(path):
    require(path.resolve() == path, path)
    return json.loads(path.read_text())


def validate(path):
    require(path.resolve() == path, path)
    lines = path.read_text().splitlines()
    require(lines and lines[0] == "---" and "---" in lines[1:], path)
    # この目録の name と description は単一行のスカラーに限定する。
    header = lines[1:lines.index("---", 1)]
    for key in ("name", "description"):
        values = [s.split(":", 1)[1].strip().strip('"').strip()
                  for s in header if s.startswith(key + ":")]
        require(len(values) == 1 and values[0], f"{path}: {key}")
        if key == "name":
            require(values[0] == path.parent.name and re.fullmatch("[a-z0-9-]+", values[0]), path)


def catalogue():
    plugins = {}
    skills = {}
    for item in manifest(ROOT / ".claude-plugin/marketplace.json")["plugins"]:
        name, source = item["name"], item["source"]
        require(name not in plugins, f"duplicate plugin: {name}")
        if isinstance(source, dict):
            require(source.get("source") == "github" and source.get("repo"), name)
            plugins[name] = None
            continue
        require(re.fullmatch(r"\./(claude|macos|oci|pi)/plugins/[a-z0-9-]+", source), source)
        base = ROOT / source
        require(manifest(base / ".claude-plugin/plugin.json")["name"] == name, name)
        plugins[name] = base
        paths = sorted((base / "skills").glob("*/SKILL.md"))
        require(paths, f"empty plugin: {name}")
        for path in paths:
            validate(path)
            key = path.parent.name
            require(key not in skills, f"duplicate skill: {key}")
            skills[key] = (name, path.parent)
    actual = {p.parents[1] for p in ROOT.glob("*/plugins/*/.claude-plugin/plugin.json")}
    require(actual == set(plugins.values()) - {None}, "unlisted plugin")
    require(set(ROOT.glob("*/plugins/*/skills/*/SKILL.md")) ==
            {path / "SKILL.md" for _, path in skills.values()}, "unlisted skill")
    return plugins, skills


def codex(path, apply):
    home = Path.home()
    parent = home / ".agents/skills"
    for folder in (home / ".agents", parent):
        require(not folder.is_symlink() and (not folder.exists() or folder.is_dir()),
                f"conflict: {folder}")
    link = parent / path.name
    if link.is_symlink() and link.readlink() == path:
        print("ok", link, "->", path)
        return
    require(not link.is_symlink() and not link.exists(), f"conflict: {link}")
    print("link", link, "->", path)
    if apply:
        require(ROOT == home.resolve() / ".config/mise", "use the permanent checkout")
        parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(path)


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("check")
    sub.add_parser("claude").add_argument("plugin")
    link = sub.add_parser("codex")
    link.add_argument("skill")
    link.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    plugins, skills = catalogue()
    if args.command == "codex":
        require(args.skill in skills, "unknown local skill")
        codex(skills[args.skill][1], args.apply)
    elif args.command == "claude":
        require(plugins.get(args.plugin), "unknown local plugin")
        print(shlex.join(["claude", "--plugin-dir", str(plugins[args.plugin])]))
    else:
        print("offline: remote versions and client refresh unknown")
        for name, path in plugins.items():
            if path is None:
                print("external", name)
        for skill, (name, path) in skills.items():
            print(f"{name}:{skill}", path.relative_to(ROOT))
        print(f"skills:check: {len(skills)} local skills")


if __name__ == "__main__":
    main()
