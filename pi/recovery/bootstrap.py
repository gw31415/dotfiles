"""初回だけ必要な LAN 経路。通常配備および単独の pi:apply と分離する。"""

from contextlib import contextmanager
import io
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import time

from hosts import (GATE, HERE, LAN, OCI, PI, SSH, call, confirm, fingerprint, identity,
                   json_call, observed, register, report, run)
from pi_target import Stop, require

LOCAL = SSH + ["ama@" + LAN]
SOURCES = {
    "wakepi": "ec04195998f2c9c40a4e0aa2cf0eba1e6dde7fa6",
    "homectl": "94d31daca034c7721b3352c3b2c5cb723b7f71ba",
}
KERNEL = "6.18.65+rpt-rpi-v6"
KERNEL_REV = "4700e3adf3b24b39dd4929e9c6d62811ba3ccea8"
CHECK_BOARD = """set -eu
grep -aq '^Raspberry Pi Zero W ' /proc/device-tree/model
test "$(hostname)" = raspi-zerow
test "$(dpkg --print-architecture)" = armhf
grep -qx 'VERSION_CODENAME=trixie' /etc/os-release
uname -r"""
PREREQS = """set -eu
if ! command -v tailscale >/dev/null; then
    d=$(mktemp -d)
    trap 'rm -f "$d/key" "$d/source"; rmdir "$d"' EXIT
    curl -fsS --proto '=https' https://pkgs.tailscale.com/stable/raspbian/trixie.noarmor.gpg -o "$d/key"
    cat > "$d/source"
    sudo -n install -m644 "$d/key" /usr/share/keyrings/tailscale-archive-keyring.gpg
    sudo -n install -m644 "$d/source" /etc/apt/sources.list.d/tailscale.list
fi
if ! test -s "/lib/modules/$(uname -r)/updates/wakemod/dwc2.ko" ||
   ! test -s "/lib/modules/$(uname -r)/updates/wakemod/usb_f_hid.ko"; then
    sudo -n apt-get update
    sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -y install --no-install-recommends \
        tailscale git build-essential "linux-headers-$(uname -r)" initramfs-tools rsync
elif ! command -v tailscale >/dev/null; then
    sudo -n apt-get update
    sudo -n apt-get -y install tailscale
fi
sudo -n systemctl enable --now tailscaled
"""
BOOT_STATE = r"""set -eu
cat /proc/sys/kernel/random/boot_id
dir="/lib/modules/$(uname -r)/updates/wakemod"
if test -s "$dir/dwc2.ko" && test -s "$dir/usb_f_hid.ko"; then echo installed; else echo missing; fi
awk '
  /^\[/ {ignore = ($0 != "[all]" && $0 != "[pi0]" && $0 != "[pi0w]")}
  !ignore && /^dtoverlay=dwc2(,|$)/ {
    if ($0 == "dtoverlay=dwc2,dr_mode=peripheral") present=1; else conflict=1
  }
  END {print conflict ? "conflict" : (present ? "overlay" : "missing")}
' /boot/firmware/config.txt
if sudo -n grep -q dwc2_hsotg_wakeup /proc/kallsyms && test -d /sys/module/dwc2; then echo running; else echo missing; fi"""


@contextmanager
def build():
    # homectl の既存ビルドは dist を消去する。作業中の checkout は入力にすら使わず記録済み Git から展開。
    with tempfile.TemporaryDirectory(prefix="wakepi-") as tmp:
        root = Path(tmp)
        for name, revision in SOURCES.items():
            repo = Path.home() / "ghq/github.com/gw31415" / name
            work = root / name
            work.mkdir()
            payload = run(["git", "-C", repo, "archive", revision],
                          purpose=f"ghq の {name} から固定版を取得（git fetch が必要な場合あり）")
            run(["tar", "-xf", "-", "-C", work], data=payload)
        run(["make", "-C", root / "wakepi", "pi"], live=True, timeout=1800)
        run(["mise", "run", "pi:homectl", root / "homectl"], live=True, timeout=3600)
        run(["mise", "run", "pi:tailnet-gate"], live=True, timeout=1800)
        cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
        wake, home, gate = (root / "wakepi/dist/wakepi-linux-armv6", root / "homectl/dist/linux-armv6",
                            cache / "tailnet-gate/tailnet-gate-linux-armv6")
        for file in [wake, gate, *(home / n for n in ("aircon", "lamp", "mainlight", "printer", "presence", "homekit"))]:
            with file.open("rb") as f:
                hdr = f.read(20)
            require(hdr[:6] == b"\x7fELF\x01\x01" and hdr[18:20] == b"\x28\x00",
                    "ARM 32-bit 版ビルドが不正: " + file.name)
        yield (root / "wakepi/pi/kernel", {"wakepi_bin": wake, "homectl_dist": home, "tailnet_gate_bin": gate})


def wait_lan():
    end = time.monotonic() + 300
    while True:
        try:
            key = observed(LAN, "ed25519")
            break
        except (Stop, subprocess.TimeoutExpired):
            require(time.monotonic() < end, "Pi の初回起動待ちが時間切れ。2.4GHz と給電を確認")
            time.sleep(5)
    # ssh-keyscan の結果だけは信用しない。変更時には本人が別経路で照合した指紋を入力する。
    hosts = Path.home() / ".ssh/known_hosts"
    record = subprocess.run(["ssh-keygen", "-F", LAN, "-f", hosts],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    if not any(" ".join(line.split()[1:3]) == key for line in record.stdout.splitlines() if not line.startswith("#")):
        confirm("初回 LAN 接続。実機または信頼済みの経路で照合した ED25519 指紋（SHA256:…）を入力",
                fingerprint(key))
        register(LAN, {key})
    require(call(LOCAL + [CHECK_BOARD], purpose="対象の型番・ホスト名・OS を確認") == KERNEL,
            "対応カーネルと異なる。別版にパッチを流用しない")


def install_kernel(kernel):
    before, modules, overlay, running = call(LOCAL + [BOOT_STATE]).splitlines()
    require(overlay != "conflict", "USB の既存オーバーレイを確認。競合したまま追記しない")
    if modules == "installed" and overlay == "overlay" and running == "running":
        return
    if modules != "installed":
        report("動作中の版に対応した USB モジュールを構築")
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w") as t:
            for name in ["build.sh", "hid-remote-wakeup-6.18.patch"]:
                t.add(kernel / name, arcname=name)
        command = """set -eu
dir=$(mktemp -d)
trap 'rm -f "$dir/build.sh" "$dir/hid-remote-wakeup-6.18.patch"; rmdir "$dir"' EXIT
tar xf - -C "$dir"
bash "$dir/build.sh" """ + KERNEL_REV
        run(LOCAL + [command], data=data.getvalue(), timeout=3600, live=True)
    if overlay != "overlay":
        run(LOCAL + [r"printf '\n[all]\ndtoverlay=dwc2,dr_mode=peripheral\n' | sudo -n tee -a /boot/firmware/config.txt >/dev/null"])
    report("USB モジュール有効化のため再起動。起動 ID が変わるまで待機")
    run(LOCAL + ["sudo -n systemd-run --on-active=3s /usr/bin/systemctl reboot"])
    end = time.monotonic() + 300
    while time.monotonic() < end:
        time.sleep(6)
        try:
            current, *state = call(LOCAL + [BOOT_STATE]).splitlines()
        except (Stop, subprocess.TimeoutExpired):
            continue
        if current != before:
            require(state == ["installed", "overlay", "running"], "再起動後の USB モジュールが不正")
            return
    raise Stop("再起動から戻らなかった。再起動を繰り返さず接続を確認")


def login():
    # Tailscale の利用者・ACL・再認可間隔は書き換えない。URL はこの端末にだけ出す。
    def status():
        return json_call(LOCAL + ["tailscale status --json"])
    if status().get("BackendState") != "Running":
        report("Pi 本体の Tailscale ログインを端末に表示")
        run(LOCAL + ["sudo -n tailscale up --hostname=raspi-zerow"], timeout=600, live=True)
    while True:
        state = status()
        peer = state["Self"]
        if state["BackendState"] == "Running" and peer["DNSName"].split(".")[0] == PI:
            require(re.fullmatch(r"[A-Za-z0-9_-]{3,90}", peer["ID"]), "Pi の ID が不正")
            return peer["ID"]
        confirm("管理画面で旧登録と本体を確認。新しい本体の名前を raspi-zerow にして再照合する場合は OK", "OK")


def wait_gate():
    command = """set -eu
id=$(systemctl show -p InvocationID --value tailnet-gate)
test -n "$id"
sudo -n journalctl --no-pager -b "_SYSTEMD_INVOCATION_ID=$id" -o cat -n 100"""
    shown = None
    end = time.monotonic() + 600
    while time.monotonic() < end:
        logs = call(LOCAL + [command])
        ready = re.findall(r"tailnet-gate iwd-homectl: SSH on ([a-zA-Z0-9.-]+),", logs)
        if ready:
            # 起動時のログは改名後も元のまま。現在の登録が一意になったことを確認する。
            try:
                identity(GATE)
                return
            except Stop as exc:
                report(str(exc))
                confirm("家電ノードの登録・名前を管理画面で確認後、OK で再照合", "OK")
                continue
        urls = re.findall(r"https://login\.tailscale\.com/a/[A-Za-z0-9_-]+", logs)
        if urls and urls[-1] != shown:
            shown = urls[-1]
            report("家電用ノードの Tailscale ログイン（転送しない）: " + shown)
        time.sleep(5)
    raise Stop("家電用ノード未接続。二重登録せず Tailscale での本人認証を確認")


def ensure_mac_ssh(node_id):
    from hosts import verify_pi
    end = time.monotonic() + 90
    while call(LOCAL + ["tailscale debug prefs | grep -c '\"RunSSH\": true' || true"]) != "1":
        require(time.monotonic() < end, "Pi 本体で Tailscale SSH 有効化が未完了")
        time.sleep(3)
    report("Mac から Pi 本体の Tailscale SSH の公開鍵を照合")
    verify_pi(node_id)


def start(disk):
    import media
    for name in ("git", "make", "go", "mise", "uvx", "tar", "tailscale", "ssh-keygen", "ssh-keyscan",
                 "diskutil", "ioreg", "codesign", "curl"):
        require(shutil.which(name), "Mac に必要なコマンドがない: " + name)
    require(call(SSH + [OCI, "hostname"]) == OCI.split("@")[1], "OCI の接続先が不一致")
    caller = call(["git", "-C", HERE, "rev-parse", "HEAD"])
    remote = call(SSH + [OCI, "git -C ~/.config/mise rev-parse HEAD"])
    require(caller == remote, "Mac と OCI の dotfiles の版を揃えて再開")
    if disk:
        report("カード消去前に、OCI 側だけで控えの復元可否を確認")
        run(SSH + [OCI, "python3 -I -B .config/mise/pi/recovery/recover.py --preflight"],
            live=True, timeout=420, purpose="OCI のバックアップ事前確認")
    else:
        media.receive_key()
        wait_lan()
    with build() as (kernel, bins):
        if disk:
            media.prepare(disk)
            report("Pi Zero W の初回 SSH、OS・カーネル照合")
            wait_lan()
        run(LOCAL + [PREREQS], data=(HERE.parent / "apt/tailscale.list").read_bytes(),
            timeout=2400, live=True)
        install_kernel(kernel)
        node_id = login()
        report("LAN 経由で初期配備。本体の Tailscale SSH が使えるまでこの経路を保つ")
        options = dict(ssh_hostname=LAN, ssh_strict_host_key_checking="yes",
                       ssh_known_hosts_file=Path.home() / ".ssh/known_hosts", recovery="yes")
        apply = ["mise", "run", "pi:apply", "-y"]
        for name, value in options.items():
            apply += ["--data", f"{name}={value}"]
        deploy = apply.copy()
        for name, value in bins.items():
            deploy += ["--data", f"{name}={value}"]
        run(deploy, timeout=3600, live=True)
        # pyinfra は作業前に UID を読む。agent を今回作ったときだけ配備を収束させる。
        limits = 'test -s "/etc/systemd/system/user-$(id -u agent).slice.d/limits.conf" && echo ok || true'
        if call(LOCAL + [limits]) != "ok":
            run(apply, timeout=1200, live=True)
            require(call(LOCAL + [limits]) == "ok", "新規 agent のリソース上限が未設定")
        wait_gate()
        ensure_mac_ssh(node_id)
        return node_id
