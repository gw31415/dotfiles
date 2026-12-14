"""追跡対象の宣言から棚卸し表を標準出力に作る。ホームの状態や秘密は読まない。"""
from collections import Counter
import json
from pathlib import Path
import tomllib

ROOT = Path(__file__).resolve().parents[1]


def dependencies(section, key):
    if section == "wrappers":
        return {"ssh": "tssh + ssh"}.get(key, "unknown")
    if section == "tool_alias":
        return "mise github backend"
    if key.startswith("RCLONE_"):
        return "rclone + security/Keychain"
    return {"EDITOR": "nvim", "GOPATH": "go", "_.path": "Homebrew",
            "SSH_SK_PROVIDER": "ssh + tssh + ssh-keychain", "MOS_NO_UPDATE_CHECK": "mos",
            "GNCARDS_DATA": "goodnotes-cards"}.get(key, "unknown")


def inventory():
    for module in ("", ".macos", ".oci"):
        host = module[1:] or "macos+oci"
        config = tomllib.loads((ROOT / f"config{module}.toml").read_text())
        lock = tomllib.loads((ROOT / f"mise{module}.lock").read_text())["tools"]
        tools = config["tools"]
        if tools.keys() != lock.keys():
            raise ValueError(f"{module} lock drift: {tools.keys() ^ lock.keys()}")
        print(f"\n[config{module}.toml → mise{module}.lock]")
        for name, spec in tools.items():
            row, = lock[name]
            requested = spec if isinstance(spec, str) else spec["version"]
            version = row["version"]
            matches = version == requested or (requested.count(".") < 2 and version.startswith(requested + "."))
            if requested not in row["specifiers"] or (requested[0].isdigit() and not matches):
                raise ValueError(f"lock drift: {name} {requested} -> {version}")
            platforms = [p for p in ("macos-arm64", "linux-arm64")
                         if row.get("platforms." + p, {}).get("url")
                         and row["platforms." + p].get("checksum")]
            for key, files in (("aube", ("aube-lock.yaml", "package.json")),
                               ("uv", ("uv.lock", "pyproject.toml"))):
                if key in row:
                    for file in files:
                        path = ROOT / row[key]["path"] / file
                        if not path.is_file():
                            raise FileNotFoundError(path)
                    platforms.append(key)
            os_filter = spec.get("os", []) if isinstance(spec, dict) else []
            print(host, "tools", name, requested, "→", version, row["backend"],
                  ",".join(platforms) or "inspect backend", *os_filter)
        for target, spec in config["dotfiles"].items():
            if not (ROOT / spec["source"]).exists():
                raise ValueError(f"missing {target}")
            print(host, "dotfiles", target, spec["mode"], spec["source"])
        for section in ("env", "wrappers", "tool_alias"):
            for name, value in config.get(section, {}).items():
                keys = ["_." + key for key in value] if name == "_" else [name]
                for key in keys:
                    print(host, section, key,
                          "requires", dependencies(section, key))
        b = config["bootstrap"]
        for task in config.get("tasks", {}):
            print(host, "task", task)
        if "user" in b:
            print(host, "user", *b["user"])
        for hook in b.get("hooks", {}):
            print(host, "hook", hook)
        for name in b.get("packages", {}):
            print(host, "floating", name)
        if "macos" in b:
            print(host, "defaults", *b["macos"]["defaults"])
            for item in b["macos"].get("defaults_entries", []):
                print(host, "defaults_entries", item["domain"], item["key"], *item["path"])
            print(host, "launchd", *b["macos"]["launchd"]["agents"])
        if "linux" in b:
            print(host, "systemd", *b["linux"]["systemd"]["units"])
    print("manual:pending CLT Homebrew mise accounts permissions data native checks (restore/README.md)")
    print("\n[backup manifest only, content and freshness unknown]")
    layout = json.loads((ROOT / "cloudflare/machine-secrets/secrets.json").read_text())
    counts = Counter(row["host"] for row in layout["secrets"].values())
    for host in sorted({"mac", "oci", "pi"} | counts.keys()):
        print(host, counts[host])


if __name__ == "__main__":
    inventory()
