"""Pi に常設しない復旧用の処理。標準出力に設定本体・鍵・認証情報を出さない。"""

import io
import json
import os
from pathlib import Path
import re
import select
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

BASE = Path("/home/agent")
CONFIG = BASE / ".config/homectl/homectl.json"
STATE = BASE / ".local/share/homectl/homekit"
MAC = r"(?:[0-9A-F]{2}:){5}[0-9A-F]{2}"
MAX = 16 * 1024 * 1024


class Stop(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Stop(reason)


def address(value):
    require(isinstance(value, str) and re.fullmatch(MAC, value.upper()), "BLE アドレス形式が不正")
    return value.upper()


def parse_config(data):
    value = json.loads(data)
    address(value["hue"]["lights"]["lamp"])
    return value


def no_links(path):
    require(not any(p.is_symlink() for p in (path, *path.parents)), "復旧先にシンボリックリンクがある")


def installed(path):
    no_links(path)
    if not path.exists():
        return False
    require(path.stat().st_uid == os.geteuid(), "既存の所有者が異なる")
    if path == CONFIG:
        require(path.is_file() and not path.stat().st_mode & 0o077, "設定の権限が不正")
        parse_config(path.read_bytes())
    else:
        require(path.is_dir() and not path.stat().st_mode & 0o077 and any(path.iterdir()),
                "HomeKit の既存状態が空または権限が不正")
    return True


def save_config(content, original=None):
    no_links(CONFIG)
    CONFIG.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=CONFIG.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(content)
            f.flush()
            if original is not None:
                old = CONFIG.stat()
                os.fchown(f.fileno(), old.st_uid, old.st_gid)
                os.fchmod(f.fileno(), stat.S_IMODE(old.st_mode))
            os.fsync(f.fileno())
            if original is None:
                os.link(tmp, CONFIG)  # 作成直前に別の復旧が完了しても上書きしない
            else:
                require(CONFIG.read_bytes() == original, "設定が変更されたので再照合が必要")
                os.replace(tmp, CONFIG)
        finally:
            tmp.unlink(missing_ok=True)


def homekit_archive(data, stage=None):
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        total = 0
        files = set()
        for i, item in enumerate(tar):
            parts = Path(item.name).parts
            require(
                parts and parts[0] == "homekit" and ".." not in parts
                and (item.isdir() or (item.isfile() and len(parts) >= 2)) and i < 4096
                and item.size >= 0,
                "HomeKit のアーカイブ形式が不正",
            )
            total += item.size
            require(0 <= total <= MAX, "HomeKit の展開サイズが上限超過")
            name = Path(*parts)
            require(name not in files and not any(p in files for p in name.parents),
                    "HomeKit 内のパスが重複")
            if item.isdir():
                if stage:
                    (stage / name).mkdir(mode=0o700, parents=True, exist_ok=True)
                continue
            files.add(name)
            body = tar.extractfile(item).read()
            require(len(body) == item.size, "HomeKit のバックアップが途中で途切れた")
            if stage:
                target = stage / name
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                with target.open("xb") as out:
                    out.write(body)
        require(total and files, "HomeKit のバックアップが空")


def restore_homekit(data):
    no_links(STATE)
    STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=STATE.parent) as stage:
        homekit_archive(data, Path(stage))
        require(not os.path.lexists(STATE), "HomeKit の復旧先が既に存在")
        os.rename(Path(stage) / "homekit", STATE)


def restore(kind, data):
    require(0 < len(data) <= MAX, "バックアップが空または上限超過")
    if kind == "config":
        parse_config(data)
        save_config(data)
    else:
        require(kind == "homekit", "不明な復旧対象")
        restore_homekit(data)


def update_lamp(before, after):
    require(installed(CONFIG), "家電設定がない")
    original = CONFIG.read_bytes()
    value = parse_config(original)
    lights = value["hue"]["lights"]
    require(address(lights["lamp"]) == address(before), "Hue の登録値が変更された")
    if address(before) != address(after):
        lights["lamp"] = address(after)
        save_config((json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode(), original)


def bond(device):
    p = subprocess.run(["bluetoothctl", "info", address(device)], stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT, text=True, timeout=10, env=dict(os.environ, LC_ALL="C"))
    if "not available" in p.stdout:
        return False
    require(p.returncode == 0, "BlueZ への照会に失敗")
    flags = dict(re.findall(r"(?m)^\s*(Paired|Bonded): (yes|no)\s*$", p.stdout))
    require(len(flags) == 2 and flags["Paired"] == flags["Bonded"], "既存のペアリングが不完全。自動解除しない")
    return flags["Bonded"] == "yes"


def pair(device):
    # bluetoothctl の pair は既存のペアを解除し得る。未登録の個体だけ、同じスキャン中に行う。
    device = address(device)
    if bond(device):
        return
    master, slave = os.openpty()
    try:
        proc = subprocess.Popen(["bluetoothctl", "--agent", "NoInputNoOutput"],
                                stdin=slave, stdout=slave, stderr=slave, env=dict(os.environ, LC_ALL="C"))
    finally:
        os.close(slave)

    def until(command, expected, timeout=12):
        if command:
            os.write(master, (command + "\n").encode())
        end, buf = time.monotonic() + timeout, ""
        while time.monotonic() < end:
            if not select.select([master], [], [], max(end - time.monotonic(), 0))[0]:
                break
            buf = (buf + os.read(master, 8192).decode(errors="replace"))[-32768:]
            clean = re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", buf)
            require(not re.search("AuthenticationFailed|Failed to pair|No default controller|not available", clean),
                    "Hue アプリで「検出可能にする」を押して閉じ、再開")
            if re.search(expected, clean, re.I):
                return
        raise Stop("BlueZ の応答待ちが時間切れ。壁スイッチと検出可能状態を確認")

    try:
        until("", r"Agent registered")
        until("default-agent", r"Default agent request successful")
        until("scan on", r"Device " + device + r"\b", 30)
        if not bond(device):
            until("pair " + device, "Pairing successful", 45)
        require(bond(device), "ペアリングの再確認に失敗。設定は未変更")
    finally:
        os.close(master)
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def bridge():
    # 前回、設定だけ変更して再起動前に中断した場合も更新を拾う。
    fields = subprocess.check_output(
        ["systemctl", "show", "homectl-homekit@agent", "-p", "Job", "-p", "ActiveState",
         "-p", "ActiveEnterTimestampMonotonic", "-p", "UnitFileState"], timeout=10, text=True,
    )
    status = dict(line.split("=", 1) for line in fields.splitlines())
    require(not status["Job"], "HomeKit の別の作業が進行中")
    if status["ActiveState"] in {"inactive", "failed"}:
        return "start"
    require(status["ActiveState"] == "active", "HomeKit の状態が移行中")
    stamp = int(status["ActiveEnterTimestampMonotonic"]) / 1_000_000
    since_start = time.monotonic() - stamp
    if time.time() - CONFIG.stat().st_mtime <= since_start:
        return "restart"
    return "ok" if status["UnitFileState"] == "enabled" else "enable"


def main(argv):
    os.umask(0o077)
    match argv:
        case ["state"]:
            print(json.dumps({"config": installed(CONFIG), "homekit": installed(STATE)}))
        case ["restore", kind]:
            restore(kind, sys.stdin.buffer.read(MAX + 1))
        case ["address"]:
            require(installed(CONFIG), "家電設定がない")
            print(address(parse_config(CONFIG.read_bytes())["hue"]["lights"]["lamp"]))
        case ["bond", device]:
            print("yes" if bond(device) else "no")
        case ["pair", device]:
            pair(device)
        case ["change", old, new]:
            update_lamp(old, new)
        case ["bridge"]:
            print(bridge())
        case ["usb"]:
            path = Path("/run/wakepi/mac.json")
            state = json.loads(path.read_bytes())
            require(-5 <= time.time() - path.stat().st_mtime <= 90, "Mac との疎通記録が古い")
            require(state.get("ready") is True and state.get("usb") in ("configured", "suspended"),
                    "USB の応答または wakepi の準備待ち")
        case _:
            raise Stop("不明な処理")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Stop as e:
        sys.exit("Pi: " + str(e))
    except Exception:
        sys.exit("Pi: 状態または受け取ったデータが不正。既存データを消さずに確認")
