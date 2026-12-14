"""共有スキルのローカル検査と明示的なアダプター。外部の同期状態は読まない。"""
import argparse
import json
from pathlib import Path
import re
from runpy import run_path
import shlex
import sys
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
source = run_path(str(ROOT / "restore/source.py"))
git, reviewed = source["git"], source["reviewed"]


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
    if path.parent.name == "rex" and header[2:] == ["metadata:", '  rex-stub: "2"']:
        header = header[:2]
    require(len(header) == 2, path)
    for key, line in zip(("name", "description"), header):
        require(line.startswith(key + ": "), path)
        value = line[len(key) + 2:]
        if value.startswith('"'):
            require(re.fullmatch(r'"[^"\\]+"', value), path)
            value = value[1:-1]
        else:
            require(re.match(r"[a-zA-Z一-龯ぁ-んァ-ヿ]", value)
                    and value.strip().lower() not in {"yes", "no", "true", "false", "null", "on", "off"}
                    and ": " not in value and " #" not in value and not value.endswith(":"), path)
        require(value.isprintable() and value.strip() and len(value) <= 1024, path)
        if key == "name":
            require(value == path.parent.name and re.fullmatch("[a-z0-9-]+", value), path)
    check_references(path, lines[lines.index("---", 1) + 1:])


# この目録で使う単純な inline link のみ。外部URLや見出しは問い合わせない。
LINK = re.compile(r"(?<!\\)\]\(\s*(?:<([^>]+)>|([^()\s]+))")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
CODE = re.compile(r"(`+)[^`]*\1")


def check_references(path, content):
    fence = None
    for line in content:
        marker = FENCE.match(line)
        if fence:
            if (marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence)
                    and not marker[2].strip()):
                fence = None
            continue
        if marker:
            fence = marker[1]
            continue
        for match in LINK.finditer(CODE.sub("", line)):
            url = urlsplit(match[1] or match[2])
            if url.scheme or url.netloc or not url.path:
                continue
            relative = Path(unquote(url.path))
            target = path.parent / relative
            resolved = target.resolve()
            local = (not relative.is_absolute() and resolved.is_relative_to(path.parent)
                     and resolved.is_file() and not target.is_symlink())
            require(local, f"{path}: invalid packaged reference: {url.path}")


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
    parser.add_argument("--revision")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("check")
    sub.add_parser("claude").add_argument("plugin")
    link = sub.add_parser("codex")
    link.add_argument("skill")
    link.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    print("checkout", ROOT, "HEAD", git("rev-parse", "HEAD"), file=sys.stderr)
    plugins, skills = catalogue()
    if args.revision is not None:
        require(git("rev-parse", "HEAD") == args.revision, "revision mismatch")
        for path in plugins.values():
            if path:
                reviewed(path)
    if args.revision is not None or args.command in ("codex", "claude"):
        reviewed(ROOT / ".claude-plugin/marketplace.json")
    if args.command == "codex":
        require(args.skill in skills, "unknown local skill")
        reviewed(skills[args.skill][1])
        codex(skills[args.skill][1], args.apply)
    elif args.command == "claude":
        require(plugins.get(args.plugin), "unknown local plugin")
        reviewed(plugins[args.plugin])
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
