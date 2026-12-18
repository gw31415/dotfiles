"""One reviewed action per commit. The daily runner can only use apply."""
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MARK = ".auto-managed"
UPSTREAM = {"rex": "rex skill setup --agent claude", "motionscript": "mos skill (Mac)"}


def check(ok, message):
    if not ok:
        raise ValueError(message)


def git(*args, cwd=ROOT):
    return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()


def inventory(base):
    paths = git("ls-tree", "-r", "--name-only", base).splitlines()
    files = set(paths)
    result = {}
    for f in paths:
        m = re.fullmatch(r"(claude|oci|macos|pi)/plugins/([\w-]+)/skills/([a-z0-9-]+)/SKILL.md", f)
        if not m:
            continue
        name = m[3]
        check(name not in result, "ambiguous skill")
        path = f.rsplit("/", 1)[0]
        marker = path + "/" + MARK
        auto = marker in files and git("show", base + ":" + marker) == "auto-v1"
        result[name] = dict(path=path, group="auto" if auto else "protected")
        if name in UPSTREAM:
            result[name].update(group="upstream", source=UPSTREAM[name])
    official=json.loads(git("show",base+":oci/mcp-usage/official.json"))
    for name, item in official["skills"].items():
        check(name not in result, "ambiguous official skill")
        result[name]=dict(group="upstream",source=item["plugin"]+"@claude-plugins-official",
                          path="plugins/"+item["plugin"]+"/skills/"+name, revision=official["revision"])
    return result


def plan(op, name, skills, body=None, move=False):
    check(re.fullmatch("[a-z0-9][a-z0-9-]{0,79}", name), "invalid name")
    check(name not in UPSTREAM and skills.get(name,{}).get("group")!="upstream", "upstream only")
    skill = skills.get(name)
    if move:
        check(skill and op in ("auto", "protected") and skill["group"] != op, "invalid transfer")
        return skill["path"], {MARK: "auto-v1\n" if op == "auto" else None}
    check(op in ("create", "update", "retire"), "unsupported operation")
    if op == "create":
        check(not skill, "name in use")
        path = "claude/plugins/dev/skills/" + name
    else:
        check(skill and skill["group"] == "auto", "protected or unknown skill")
        path = skill["path"]
    if op == "retire":
        return path, {"SKILL.md": None, MARK: None}
    check(isinstance(body, str) and 0 < len(body) <= 16000 and "\0" not in body, "invalid body")
    check(body.startswith("---\nname: " + name + "\n") and "\n---\n" in body, "invalid header")
    changes = {"SKILL.md": body.rstrip() + "\n"}
    if op == "create":
        changes[MARK] = "auto-v1\n"
    return path, changes


def publish(base, op, name, body=None, move=False):
    check(re.fullmatch("[a-f0-9]{40}", base), "full revision required")
    check(git("branch", "--show-current") == "main" and git("rev-parse", "HEAD") == base, "stale checkout")
    path, changes = plan(op, name, inventory(base), body, move)
    git("fetch", "origin", "main")
    check(git("rev-parse", "FETCH_HEAD") == base, "remote changed")
    with tempfile.TemporaryDirectory() as tmp:
        tree = Path(tmp) / "review"
        git("worktree", "add", "--detach", str(tree), base)
        try:
            folder = tree / path
            check(folder.resolve() == folder, "unsafe folder")
            if op == "create":
                folder.mkdir()
            if op == "retire":
                check({p.name for p in folder.iterdir()} == set(changes), "review resources separately")
                check(name not in ("publish-skill", "self-improve", "skill-review"), "reserved")
                refs = subprocess.run(["git","grep","-Fl","-e",name,"--","claude","oci","pi","macos",":(exclude)"+path,":(exclude)claude/lessons.md"],cwd=tree)
                check(refs.returncode == 1, "referenced or lookup failed")
            for file, value in changes.items():
                dest = folder / file
                check(not dest.is_symlink(), "unexpected link")
                if value is None:
                    dest.unlink()
                else:
                    dest.write_text(value)
            git("add", "--", path, cwd=tree)
            if not move:
                subprocess.run(["sh","claude/self-improve-guard.sh"], cwd=tree, check=True)
            subprocess.run(["sh","claude/skills-check.sh"], cwd=tree, check=True, stdout=subprocess.DEVNULL)
            prefix = "skill-group" if move else "skill-learn"
            git("commit","-m",f"{prefix}({name}): {op}",cwd=tree)
            sha = git("rev-parse","HEAD",cwd=tree)
            check(git("rev-parse","HEAD")==base and not git("status","--porcelain","--",path), "local conflict")
            git("push","origin",sha+":refs/heads/main",cwd=tree)
            git("merge","--ff-only",sha)
            print(sha)
        finally:
            git("worktree","remove","--force",str(tree))


if __name__ == "__main__":
    cmd, *args = sys.argv[1:]
    if cmd == "list":
        base = git("rev-parse","HEAD")
        print(json.dumps(dict(base=base, skills=inventory(base))))
    elif cmd == "move":
        name, group = args
        publish(git("rev-parse","HEAD"), group, name, move=True)
    elif cmd == "apply":
        base, op, name = args
        publish(base, op, name, None if op=="retire" else sys.stdin.read())
    else:
        raise SystemExit("list | move NAME auto|protected | apply BASE create|update|retire NAME")
