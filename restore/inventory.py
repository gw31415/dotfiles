"""追跡対象の宣言から棚卸し表を標準出力に作る。ホームの状態や秘密は読まない。"""
from collections import Counter
import json
from pathlib import Path
from runpy import run_path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
mac = SimpleNamespace(**run_path(str(ROOT / "restore/mac.py")))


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
    mac.reviewed(ROOT / "restore/phases")
    phases = {"~/" + target: phase for phase, (_, paths) in mac.PHASES.items()
              for target in paths if target.startswith(".")}
    for module in ("", ".macos", ".oci"):
        manual = "excluded:oci" if module == ".oci" else "manual:pending"
        mac.reviewed(ROOT / f"config{module}.toml")
        mac.reviewed(ROOT / f"mise{module}.lock")
        config = mac.read(f"config{module}.toml")
        lock = mac.read(f"mise{module}.lock")["tools"]
        tools = config["tools"]
        if tools.keys() != lock.keys():
            raise ValueError(f"{module} lock drift: {tools.keys() ^ lock.keys()}")
        print(f"\n[config{module}.toml → mise{module}.lock]")
        for name, spec in tools.items():
            row, = lock[name]
            mac.locked(name, spec, row)
            requested = spec if isinstance(spec, str) else spec["version"]
            platforms = [p for p in ("macos-arm64", "linux-arm64")
                         if row.get("platforms." + p, {}).get("url")
                         and row["platforms." + p].get("checksum")]
            for key, files in (("aube", ("aube-lock.yaml", "package.json")),
                               ("uv", ("uv.lock", "pyproject.toml"))):
                if key in row:
                    for file in files:
                        path = ROOT / row[key]["path"] / file
                        mac.reviewed(path)
                    platforms.append(key)
            phase = "python" if name == "python" else "tools" if name in mac.TOOLS else manual
            if isinstance(spec, dict) and spec.get("os") == ["linux"]:
                phase = "excluded:linux"
            print(phase, name, requested, "→", row["version"], row["backend"],
                  ",".join(platforms) or "inspect backend")
        for target, spec in config["dotfiles"].items():
            if not (ROOT / spec["source"]).exists():
                raise ValueError(f"missing {target}")
            mode = mac.mode_for(target[2:], spec)
            if target in phases:
                mac.reviewed(ROOT / spec["source"], each=mode == "symlink-each")
            print(phases.get(target, manual), target, spec["mode"], spec["source"],
                  "Mac=" + mode if target in phases else "")
        for section in ("env", "wrappers", "tool_alias"):
            for name, value in config.get(section, {}).items():
                keys = ["_." + key for key in value] if name == "_" else [name]
                for key in keys:
                    print(manual, module[1:] or "macos+oci", section, key,
                          "requires", dependencies(section, key))
        b = config["bootstrap"]
        for task in config.get("tasks", {}):
            print("excluded:task", task)
        if "user" in b:
            print(manual, "user", *b["user"])
        for hook in b.get("hooks", {}):
            print("excluded:hook", hook)
        for name in b.get("packages", {}):
            print(manual, "floating", name)
        if "macos" in b:
            print(manual, "defaults", *b["macos"]["defaults"])
            for item in b["macos"].get("defaults_entries", []):
                print(manual, "defaults_entries", item["domain"], item["key"], *item["path"])
            print(manual, "launchd", *b["macos"]["launchd"]["agents"])
        if "linux" in b:
            print(manual, "systemd", *b["linux"]["systemd"]["units"])
    print("manual:pending CLT Homebrew mise accounts permissions data native checks (restore/README.md)")
    print("\n[backup manifest only, content and freshness unknown]")
    mac.reviewed(ROOT / "cloudflare/machine-secrets/secrets.json")
    layout = json.loads((ROOT / "cloudflare/machine-secrets/secrets.json").read_text())
    counts = Counter(row["host"] for row in layout["secrets"].values())
    for host in sorted({"mac", "oci", "pi"} | counts.keys()):
        print(host, counts[host])


if __name__ == "__main__":
    inventory()
