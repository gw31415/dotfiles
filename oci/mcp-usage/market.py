"""Read metadata from a fixed official catalog. Queries stay local."""
import base64
import json
import re
import subprocess
import time
import argparse
from pathlib import Path

REPO = "anthropics/claude-plugins-official"
ALIASES = {
    "設計": "design", "デザイン": "design", "レビュー": "review",
    "自動化": "automation", "テスト": "test", "開発": "development",
    "スキル": "skill", "プラグイン": "plugin", "文書": "documentation",
    "画面": "frontend", "改善": "improve", "移行": "migration",
}


def api(path):
    raw = subprocess.check_output(
        ["gh", "api", "--hostname", "github.com", "repos/"+REPO+"/"+path], timeout=25)
    return json.loads(raw)


def search(plugins, tree, sha, query):
    if tree.get("truncated") is not False or not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("incomplete catalog")
    terms = {ALIASES.get(t,t) for t in query.lower().split() if len(t)>1}
    rows = []
    for p in plugins:
        name = p["name"]
        if not re.fullmatch("[a-z0-9-]+",name) or p.get("source") != "./plugins/"+name:
            continue
        if (p.get("author") or {}).get("name") != "Anthropic":
            continue
        if set(p) & {"hooks","mcpServers","lspServers","commands","agents","dependencies"}:
            continue
        prefix = "plugins/"+name+"/"
        files = [f for f in tree["tree"] if f["path"].startswith(prefix) and f["type"]!="tree"]
        if any(f["mode"]!="100644" or not (
                f["path"].lower().endswith((".md",".txt","/license")) or
                f["path"]==prefix+".claude-plugin/plugin.json") for f in files):
            continue
        for f in files:
            path = f["path"]
            m = re.fullmatch(re.escape(prefix)+r"skills/([a-zA-Z0-9_-]+)/SKILL.md",path)
            if not m:
                continue
            skill = m[1]
            haystack = (name+" "+skill+" "+p.get("description","")).lower()
            score = sum(1+2*(t in skill.lower()) for t in terms if t in haystack)
            if score or not query.strip():
                rows.append(dict(plugin=name,skill=skill,score=score,
                    url=f"https://github.com/{REPO}/blob/{sha}/{path}",blob=f["sha"]))
    return sorted(rows,key=lambda r:(-r["score"],r["skill"]))


def clean_manifest(data, name):
    allowed = {"name","version","description","author","homepage","repository","license","keywords"}
    return data.get("name")==name and not set(data)-allowed and (data.get("author") or {}).get("name")=="Anthropic"


def recent(directory, key, now):
    if not re.fullmatch("[a-z0-9-]+/[a-zA-Z0-9_-]+",key):
        raise ValueError("invalid candidate")
    path = directory / key.replace("/",".")
    if path.with_suffix(path.suffix+".declined").exists():
        return True
    return path.exists() and now-path.stat().st_mtime < 30*86400


def main(query,suggest=False,directory=None):
    sha = api("commits/HEAD")["sha"]
    catalog = api("contents/.claude-plugin/marketplace.json?ref="+sha)
    plugins = json.loads(base64.b64decode(catalog["content"]))["plugins"]
    tree = api("git/trees/"+sha+"?recursive=1")
    candidates = search(plugins,tree,sha,query)
    verified = set()
    paths = {f["path"] for f in tree["tree"]}
    for name in sorted({c["plugin"] for c in candidates}):
        path = "plugins/"+name+"/.claude-plugin/plugin.json"
        if path not in paths:
            continue
        data = json.loads(base64.b64decode(api("contents/"+path+"?ref="+sha)["content"]))
        if clean_manifest(data,name):
            verified.add(name)
    candidates = [c for c in candidates if c["plugin"] in verified]
    if suggest:
        installed=json.loads(Path(__file__).with_name("official.json").read_text())["skills"]
        candidates = [c for c in candidates if c["skill"] not in installed and not recent(directory,c["plugin"]+"/"+c["skill"],time.time())]
    print(json.dumps(dict(revision=sha,total=len(candidates),candidates=candidates[:10]),indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--suggest",action="store_true")
    mode.add_argument("--shown")
    mode.add_argument("--declined")
    parser.add_argument("query",nargs="*")
    args = parser.parse_args()
    directory = Path.home()/".local/state/mcp-usage/suggestions"
    if args.declined:
        recent(directory,args.declined,time.time())
        directory.mkdir(parents=True,mode=0o700,exist_ok=True)
        (directory / (args.declined.replace("/",".")+".declined")).touch(mode=0o600)
    elif args.shown:
        if not recent(directory,args.shown,time.time()):
            directory.mkdir(parents=True,mode=0o700,exist_ok=True)
            (directory / args.shown.replace("/",".")).touch(mode=0o600)
    else:
        main(" ".join(args.query),args.suggest,directory)
