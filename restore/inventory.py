"""追跡対象の宣言から棚卸し表を標準出力に作る。ホームの状態や秘密は読まない。"""
from collections import Counter
import json
from mac import GROUPS, ROOT, TOOLS, read


def inventory():
    phases = {"~/" + target: phase for phase, paths in GROUPS.items() for target in paths}
    for module in ("", ".macos", ".oci"):
        config = read(f"config{module}.toml")
        lock = read(f"mise{module}.lock")["tools"]
        tools = config["tools"]
        if tools.keys() != lock.keys():
            raise ValueError(f"{module} lock drift: {tools.keys() ^ lock.keys()}")
        print(f"\n[config{module}.toml → mise{module}.lock]")
        for name, spec in tools.items():
            row, = lock[name]
            requested = spec if isinstance(spec, str) else spec["version"]
            platforms = [p for p in ("macos-arm64", "linux-arm64")
                         if row.get("platforms." + p, {}).get("url")
                         and row["platforms." + p].get("checksum")]
            for key, files in (("aube", ("aube-lock.yaml", "package.json")),
                               ("uv", ("uv.lock", "pyproject.toml"))):
                if key in row:
                    for file in files:
                        path = ROOT / row[key]["path"] / file
                        if not path.is_file():
                            raise ValueError(f"missing {path}")
                    platforms.append(key)
            phase = "python" if name == "python" else "tools" if name in TOOLS else "manual"
            print(phase, name, requested, "→", row["version"], row["backend"],
                  ",".join(platforms) or "inspect backend")
        for target, spec in config["dotfiles"].items():
            if not (ROOT / spec["source"]).exists():
                raise ValueError(f"missing {target}")
            print(phases.get(target, "manual"), target, spec["mode"], spec["source"])
        b = config["bootstrap"]
        print("tasks", *config.get("tasks", {}))
        print("hooks", *b.get("hooks", {}))
        for name in b.get("packages", {}):
            print("floating", name)
        if "macos" in b:
            print("defaults", *b["macos"]["defaults"])
            print("launchd", *b["macos"]["launchd"]["agents"])
        if "linux" in b:
            print("systemd", *b["linux"]["systemd"]["units"])
    print("\n[backup manifest only, content and freshness unknown]")
    layout = json.loads((ROOT / "cloudflare/machine-secrets/secrets.json").read_text())
    counts = Counter(row["host"] for row in layout["secrets"].values())
    for host in sorted({"mac", "oci", "pi"} | counts.keys()):
        print(host, counts[host])


if __name__ == "__main__":
    inventory()
