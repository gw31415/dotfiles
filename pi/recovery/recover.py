"""Pi 再構築の入口。段階はファイルの有無ではなく接続先の現在の状態で判断する。"""

import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import socket
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from hosts import (APPLIANCES, HERE, MANAGE, OCI, SSH, call, confirm, json_call,
                   report, run, target, verify_gate, verify_pi)
from pi_target import MAX, Stop, address, homekit_archive, parse_config, require

HEALTH = """set -eu
grep -aq '^Raspberry Pi Zero W ' /proc/device-tree/model
test -x /usr/local/sbin/wakepi
test "$(readlink /usr/local/sbin/wake-mac)" = /usr/local/sbin/wakepi
for app in aircon lamp mainlight printer presence homekit tailnet-gate; do
    test -x "/usr/local/bin/$app"
done
for unit in hidgadget wakepi-status bluetooth-unblock bluetooth tailnet-gate tinyproxy homectl-homekit@agent; do
    systemctl is-active --quiet "$unit"
done
for mod in dwc2 usb_f_hid; do
    test -d "/sys/module/$mod"
    test "$(/usr/sbin/modinfo -n "$mod")" = "/lib/modules/$(uname -r)/updates/wakemod/$mod.ko"
done
sudo -n grep -q dwc2_hsotg_wakeup /proc/kallsyms
test -s "/etc/systemd/system/user-$(id -u agent).slice.d/limits.conf"
test -c /dev/hidg0
test -c /dev/hidg1"""
BACKUPS = {"config": "pi_homectl_config", "homekit": "pi_homekit_state"}


@contextmanager
def lock():
    root = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "wakepi"
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not root.is_symlink() and root.stat().st_uid == os.getuid()
            and not root.stat().st_mode & 0o077, "復旧ロックの保存先が不正")
    flags = os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY
    with os.fdopen(os.open(root / "recovery.lock", flags, 0o600), "w") as f:
        try:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop("同じ端末で別の復旧が進行中") from None
        yield


def backup_data(name):
    source = BACKUPS[name]
    data = run(["sh", "-ec", '. "$1"; oci restore "$2" -', "recover",
                HERE.parent / "oci-secrets.sh", source],
               timeout=180, purpose=source + " の読み出し")
    require(0 < len(data) <= MAX, source + " が空または上限超過")
    return data


def preflight():
    for cmd in ("tailscale", "ssh", "ssh-keyscan", "mise"):
        run(["sh", "-ec", 'command -v "$1"', "recover", cmd], purpose="OCI の " + cmd)
    parse_config(backup_data("config"))
    homekit_archive(backup_data("homekit"))
    report("OCI: 家電設定と HomeKit の控えをメモリ上で検証。Mac には転送しない")


def restore_missing(check):
    state = json.loads(target("state"))
    for name, source in BACKUPS.items():
        require(isinstance(state[name], bool), "設定の有無が未確認")
        if state[name]:
            continue
        require(not check, source + " が未復元")
        report(source + " の未復元分だけを戻す")
        target("restore", name, data=backup_data(name))
    current = json.loads(target("state"))
    require(all(current[name] is True for name in BACKUPS),
            "家電または HomeKit の状態を確認できない")


def select_lamp(old, devices):
    require(isinstance(devices, list), "lamp discover の形式が不正")
    seen = {address(row["address"]) for row in devices}
    if old in seen:
        return old
    require(len(seen) == 1, "Hue の候補が 0 件または複数。対象だけを検出可能にして再開")
    candidate = seen.pop()
    confirm(f"lamp の BLE アドレス: {old} → {candidate}。この電球と照合後、新しいアドレスを入力",
            candidate)
    return candidate


def read_lamp(device):
    status = json_call(APPLIANCES + ["lamp status lamp"], timeout=50, purpose="家電経由の状態照会")
    require(status["name"] == "lamp" and address(status["address"]) == device
            and status["power"] in {"on", "off"}, "lamp の応答が設定と不一致")


def lamp(check):
    old = address(target("address"))
    if target("bond", old, admin=True) == "yes":
        try:
            read_lamp(old)
            return
        except (Stop, subprocess.TimeoutExpired):
            if check:
                raise
            report("以前のペア情報はあるが状態照会に失敗。ペアを削除せず現在の候補を再照合")
    require(not check, "lamp の登録に対応する BlueZ のペアリングがない")
    confirm("Hue アプリで該当電球を検出可能にしてアプリを閉じ、準備ができたら OK", "OK")
    devices = json_call(APPLIANCES + ["lamp discover"], timeout=60, purpose="Hue の再検出")
    new = select_lamp(old, devices)
    target("pair", new, admin=True)
    require(target("bond", new, admin=True) == "yes", "Hue との再ペアリングに失敗")
    if old != new:
        target("change", old, new)
    require(address(target("address")) == new, "Hue の登録変更を反映できなかった")
    read_lamp(new)


def homekit(check):
    action = target("bridge")
    if action == "ok":
        return
    require(not check, "HomeKit が停止中、または設定が未反映: " + action)
    require(action in {"start", "enable", "restart"}, "HomeKit の状態が不明")
    command = "sudo -n systemctl enable --now homectl-homekit@agent"
    if action == "restart":
        command += " && sudo -n systemctl restart homectl-homekit@agent"
    run(MANAGE + [command], purpose="HomeKit の設定反映")
    time.sleep(3)
    require(target("bridge") == "ok", "HomeKit の起動・設定反映を確認できなかった")


def policy_pending(management, gate):
    pending = []
    if management.get("ExitNodeOption") is not True:
        pending.append("raspi-zerow の出口ノードが OCI から未確認。広告と管理画面のルート承認を確認")
    if gate.get("KeyExpiry") and not str(gate["KeyExpiry"]).startswith("0001-01-01"):
        pending.append("iwd-homectl に鍵の有効期限あり。継続運用時は管理画面の期限設定を確認")
    return pending


def post(*, check, node=None):
    report("管理用 Pi と家電用ノードの所属・公開ホスト鍵・SSH を別々に照合")
    management = verify_pi(node, check)
    gate = verify_gate(check)
    report("家電設定と HomeKit の既存ペアリングを確認")
    restore_missing(check)
    report("Hue の登録アドレスと BlueZ のペアリングを確認")
    lamp(check)
    homekit(check)
    run(MANAGE + [HEALTH], timeout=50, purpose="Pi の実行ファイル・7サービス・USB モジュール")
    target("usb")
    report("確認OK: 管理 SSH、家電用6コマンド、lamp 応答、HomeKit、USB・wakepi の準備状態")
    report("点灯・消灯、Mac の起床、ホームアプリ側の操作は行っていない")
    while pending := policy_pending(management, gate):
        for msg in pending:
            report("要確認: " + msg)
        report("https://login.tailscale.com/admin/machines")
        if check:
            raise SystemExit(3)
        confirm("必要な本人確認が済んだら OK で再照合。設定は勝手に変更しない", "OK")
        management, gate = verify_pi(node, True), verify_gate(True)


def remote_post(check, node):
    opts = ["--check"] if check else ["--post"]
    if node:
        require(re.fullmatch(r"[A-Za-z0-9_-]{3,90}", node), "Pi のノード ID が不正")
        opts += ["--node", node]
    cmd = ["python3", "-I", "-B", ".config/mise/pi/recovery/recover.py", *opts]
    ssh = SSH + (["-oBatchMode=yes"] if check else ["-t"])
    code = subprocess.run(ssh + [OCI, shlex.join(cmd)], timeout=1800).returncode
    if code == 3:
        raise SystemExit(3)
    require(code == 0, f"OCI の照合・復元 (exit {code})。SD を再作成せず --post で再開")


def main(argv):
    p = argparse.ArgumentParser(description="Pi Zero W の対話復旧。引数なしは作業の選択")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--disk", metavar="/dev/diskN", help="選択した SD を退避・再作成して初期配備")
    mode.add_argument("--resume", action="store_true", help="SD を再作成せず LAN 接続から再開")
    mode.add_argument("--post", action="store_true", help="構成済みの Pi を OCI から確認・復元")
    mode.add_argument("--check", action="store_true", help="OCI 経由の読み取り確認のみ")
    mode.add_argument("--dry-run", action="store_true", help="接続も変更もしない工程一覧")
    mode.add_argument("--preflight", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("--node", help=argparse.SUPPRESS)
    args = p.parse_args(argv)
    os.umask(0o077)
    if args.dry_run:
        report("Mac: 固定版ビルド → SD 全量退避・照合 → 明示消去確認 → OS 作成・検証")
        report("Pi: LAN 鍵確認 → カーネル → Tailscale 本体 → 初期配備 → 家電ノード認証")
        report("OCI: 鍵照合 → 不足分の復元 → Hue → HomeKit → 状態照会。変更なし")
        return
    is_oci = socket.gethostname() == OCI.split("@")[1]
    require(not args.node or is_oci and args.post, "ノード ID は OCI の後半処理専用")
    require(is_oci or sys.platform == "darwin", "本人の Mac または指定の OCI で実行")
    if args.preflight:
        require(is_oci, "控えの確認は OCI で行う")
        return preflight()
    if args.check:
        return post(check=True) if is_oci else remote_post(True, None)
    require(sys.stdin.isatty() and sys.stdout.isatty(), "本人の端末で実行。無人では --check または --dry-run")
    with lock():
        if is_oci:
            require(not args.disk and not args.resume, "SD 準備と LAN 初期配備は Mac 専用")
            return post(check=False, node=args.node)
        if not (args.post or args.resume or args.disk):
            mode = input("1: SD から再構築 / 2: 初期配備から再開 / 3: 配備済みの復元・照合 > ").strip()
            require(mode in {"1", "2", "3"}, "復旧段階を選んで再開")
            if mode == "1":
                run(["diskutil", "list", "external", "physical"], live=True)
                args.disk = input("対象の SD (/dev/diskN) > ").strip()
                require(args.disk, "SD 未選択")
            args.post = mode == "3"
        node = None
        if not args.post:
            import bootstrap
            node = bootstrap.start(args.disk)
        remote_post(False, node)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Stop as exc:
        sys.exit("中断: " + str(exc))
    except (KeyboardInterrupt, EOFError):
        sys.exit("中断。SD 作成済みなら --resume、初期配備済みなら --post から再開")
    except subprocess.TimeoutExpired:
        sys.exit("中断: 操作が時間切れ。状態を確かめて該当段階から再開")
    except Exception as exc:
        sys.exit("中断: 想定外の状態 (" + type(exc).__name__ + ")。設定値は表示しない")
