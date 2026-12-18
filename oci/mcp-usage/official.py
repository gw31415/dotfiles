"""Verify the two selected skills against the official tree. Store only hashes."""
import hashlib
import json
import re
from pathlib import Path
from market import api

PLUGINS = {"build-mcp-server": "mcp-server-dev", "playground": "playground"}


def pin():
    rev = api("commits/HEAD")["sha"]
    tree = api("git/trees/"+rev+"?recursive=1")
    if tree["truncated"]:
        raise ValueError("Incomplete tree")
    root = Path.home()/".claude/plugins"
    installed = json.loads((root/"installed_plugins.json").read_text())["plugins"]
    result = {}
    for name, plugin in PLUGINS.items():
        prefix = f"plugins/{plugin}/skills/{name}/"
        info = next(x for x in installed[plugin+"@claude-plugins-official"] if x["scope"]=="user")
        directory = Path(info["installPath"])
        if directory.parent != root/"cache/claude-plugins-official"/plugin or not re.fullmatch(r"[\w.-]+",directory.name):
            raise ValueError("Unexpected plugin path")
        digests = {}
        for f in tree["tree"]:
            if not f["path"].startswith(prefix) or f["type"]=="tree":
                continue
            rel = f["path"][len(prefix):]
            if f["mode"]!="100644" or not re.fullmatch(r"[\w/-]+\.md",rel):
                raise ValueError(rel)
            data = (directory/"skills"/name/rel).read_bytes()
            if hashlib.sha1(b"blob %d\0"%len(data)+data).hexdigest()!=f["sha"]:
                raise ValueError("Installed file differs from official source: "+rel)
            digests[rel] = hashlib.sha256(data).hexdigest()
        if "SKILL.md" not in digests:
            raise ValueError(name)
        result[name]=dict(plugin=plugin,version=directory.name,files=digests)
    return dict(revision=rev,skills=result)


if __name__=="__main__":
    path=Path(__file__).with_name("official.json")
    path.write_text(json.dumps(pin(),indent=2)+"\n")
