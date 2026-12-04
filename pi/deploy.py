"""wakepi (Raspberry Pi Zero W) の構成。Mac から pyinfra で当てる。dotfiles は Pi には置かない。

    mise run pi:apply --dry     # 差分だけ見る
    mise run pi:apply           # 当てる

当てるのは ama (パスワードなしの sudo) として。ama で SSH できることが前提。
ここに書いていないもの (Tuya の鍵 ~ama/.config/homectl/homectl.json、HomeKit のペアリング
~ama/.local/share/homectl/homekit/、Tailscale のログイン、Wi-Fi) は秘密か Pi だけが持つ状態なので、
作り直したら手で戻す (下の「作り直す手順」)。

─── 作り直す手順 ──────────────────────────────────────────────────────────
0. Raspberry Pi Imager で Raspberry Pi OS Lite (32-bit) を焼く。ホスト名 wakepi、ユーザー ama、
   SSH は公開鍵のみ (Mac の鍵)、Wi-Fi、国 JP を Imager で設定する。
1. Pi で: sudo apt install -y tailscale (apt の source はこの deploy が置くので、先に 2 を流してもよい)
   ★ sudo tailscale up --hostname=wakepi
2. Mac で: mise run pi:apply
3. リモートウェイク用のカーネル部品 (約 6 分。下の KERNEL_MODULES が無いとこの deploy が止まる):
   Pi で gw31415/wakepi の pi/kernel/build.sh <raspberrypi/linux の SHA> → 再起動
4. ★ homectl の設定: homectl light configure < light.json (wakepi ではなく homectl の README)
5. ★ Apple のホーム: journalctl -u homectl-homekit@ama | grep コード でペアリングし直す
─────────────────────────────────────────────────────────────────────────
"""

from io import StringIO
from pathlib import Path

from pyinfra import host
from pyinfra.facts.files import File
from pyinfra.facts.server import Command
from pyinfra.operations import apt, files, server, systemd

HERE = Path(__file__).parent
ROOT = HERE / "files"

# gw31415/wakepi (Pi 側の 4 本のスクリプト) と gw31415/homectl の版。上げたらハッシュも直す。
WAKEPI_REV = "603a7e6ba13ac070b3341f44abcaa3f87295d854"  # v0.4.0
WAKEPI_SCRIPTS = {
    "hidgadget.sh": "0f77dad4b0d29c7f2b3093284d1d86abbbb149edb29039c151a3a4eefdb1ee4f",
    "wake-mac": "c6bff0b8ca235545d601eeceac0acf8bba0feefd37ec0df6326e40a856d96a39",
    "wakepi-ready-check": "6cb83ee46b77fa339f7f15b3ad5339d2ac7195f5e6b0801070726aa59d05eaf7",
    "wakepi-status": "e1974edc95dd3c2271e0eccaaf64a7b13915def947b428fe34ba6cbfc2fbc174",
}
# mise の pi:apply が Mac でこの版をビルドして HOMECTL_BIN に置く。
HOMECTL_BIN = host.data.get("homectl_bin")

# VPS から入る鍵。この鍵でできるのは agent-gate が許すことだけ。
AGENT_KEYS = [
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBeiJKwBKocSLv3JFk/X0kAKQzg60adKoHxLOwooXmjJ agent@vps",
]

KERNEL_HOLD = [
    "linux-image-rpi-v6",
    "linux-headers-rpi-v6",
    "linux-image-rpi-v7",
    "linux-headers-rpi-v7",
    "linux-image-rpi-v8:arm64",
]
KERNEL_MODULES = ["dwc2.ko", "usb_f_hid.ko"]  # /lib/modules/<版>/updates/wakemod/


def put(path, mode="644", user="root", group="root"):
    """files/<path> を Pi の /<path> に置く。"""
    return files.put(
        name=f"/{path}",
        src=str(ROOT / path),
        dest=f"/{path}",
        mode=mode,
        user=user,
        group=group,
        _sudo=True,
    )


# ─── パッケージ ─────────────────────────────────────────────────────────
files.download(
    name="Tailscale の apt 鍵",
    src="https://pkgs.tailscale.com/stable/raspbian/trixie.noarmor.gpg",
    dest="/usr/share/keyrings/tailscale-archive-keyring.gpg",
    mode="644",
    _sudo=True,
)
tailscale_list = files.put(
    name="Tailscale の apt source",
    src=str(HERE / "apt/tailscale.list"),
    dest="/etc/apt/sources.list.d/tailscale.list",
    mode="644",
    _sudo=True,
)
# apt update は source を置いたときだけ (Pi Zero では 1 分ほどかかる)。
apt.update(name="apt update", _if=tailscale_list.did_change, _sudo=True)
apt.packages(
    name="パッケージ",
    # python3 は agent-gate と wakepi-status、bluez は Hue。
    packages=["tailscale", "bluez", "python3"],
    _sudo=True,
)
held = (host.get_fact(Command, "apt-mark showhold") or "").split()
for pkg in KERNEL_HOLD:
    if pkg not in held:
        server.shell(name=f"apt-mark hold {pkg}", commands=[f"apt-mark hold {pkg}"], _sudo=True)

# ─── wakepi (USB キーボードとして Mac を起こす) ───────────────────────────
files.line(
    name="config.txt: USB ガジェット (dwc2 peripheral)",
    path="/boot/firmware/config.txt",
    line="dtoverlay=dwc2,dr_mode=peripheral",
    _sudo=True,
)
kver = host.get_fact(Command, "uname -r")
for ko in KERNEL_MODULES:
    if not host.get_fact(File, f"/lib/modules/{kver}/updates/wakemod/{ko}"):
        raise SystemExit(
            f"/lib/modules/{kver}/updates/wakemod/{ko} が無い。"
            " gw31415/wakepi の pi/kernel/build.sh を Pi で流してからもう一度 (deploy.py の作り直す手順 3)"
        )
for name, sha in WAKEPI_SCRIPTS.items():
    files.download(
        name=f"/usr/local/sbin/{name} (wakepi {WAKEPI_REV[:7]})",
        src=f"https://raw.githubusercontent.com/gw31415/wakepi/{WAKEPI_REV}/pi/{name}",
        dest=f"/usr/local/sbin/{name}",
        sha256sum=sha,
        mode="755",
        _sudo=True,
    )
put("etc/wakepi/wakepi.conf")

# ─── homectl (家電) ──────────────────────────────────────────────────────
homectl = (
    files.put(
        name="/usr/local/bin/homectl",
        src=HOMECTL_BIN,
        dest="/usr/local/bin/homectl",
        mode="755",
        _sudo=True,
    )
    if HOMECTL_BIN
    else None
)

# ─── systemd ─────────────────────────────────────────────────────────────
units = [
    put("etc/systemd/system/hidgadget.service"),
    put("etc/systemd/system/wakepi-status.service"),
    put("etc/systemd/system/homectl-homekit@.service"),
]
systemd.daemon_reload(_if=lambda: any(u.did_change() for u in units), _sudo=True)
systemd.service(name="hidgadget", service="hidgadget.service", enabled=True, _sudo=True)
systemd.service(
    name="wakepi-status", service="wakepi-status.service", running=True, enabled=True, _sudo=True
)
systemd.service(
    name="homectl-homekit@ama",
    service="homectl-homekit@ama.service",
    running=True,
    enabled=True,
    _sudo=True,
)
if homectl:
    systemd.service(
        name="homectl-homekit@ama を新しい homectl で起動し直す",
        service="homectl-homekit@ama.service",
        restarted=True,
        _if=homectl.did_change,
        _sudo=True,
    )
systemd.service(name="bluetooth", service="bluetooth.service", running=True, enabled=True, _sudo=True)

# ─── agent (AI が VPS から入るユーザー) ──────────────────────────────────
# sudo グループに入れず、パスワードも無く、書ける場所も持たせない。入口は agent-gate だけで、
# 使えるコマンドは /usr/local/lib/agent/bin/ にあるものだけ (シェルも任意のプログラムも動かせない)。
#   ssh agent@wakepi homectl ac status
server.user(
    name="ユーザー agent",
    user="agent",
    home="/home/agent",
    shell="/bin/sh",  # sshd が command= を `sh -c` で動かすのに要る。対話シェルにはならない
    groups=[],
    create_home=False,
    _sudo=True,
)
# ホームと鍵は root のもの (sshd の StrictModes は root 所有を許す)。agent は自分の鍵も書き換えられない。
files.directory(name="/home/agent", path="/home/agent", user="root", group="root", mode="755", _sudo=True)
files.directory(
    name="/home/agent/.ssh", path="/home/agent/.ssh", user="root", group="root", mode="755", _sudo=True
)
files.put(
    name="/home/agent/.ssh/authorized_keys",
    src=StringIO("".join(f'restrict,command="/usr/local/bin/agent-gate" {k}\n' for k in AGENT_KEYS)),
    dest="/home/agent/.ssh/authorized_keys",
    user="root",
    group="root",
    mode="644",
    _sudo=True,
)
put("usr/local/bin/agent-gate", mode="755")
files.sync(
    name="許可リスト /usr/local/lib/agent/bin",
    src=str(ROOT / "usr/local/lib/agent/bin"),
    dest="/usr/local/lib/agent/bin",
    mode="755",
    dir_mode="755",
    user="root",
    group="root",
    delete=True,
    _sudo=True,
)
# 壊れた sudoers を置くと ama の sudo も止まるので、"." 付きの名前 (sudo は読まない) で置いて
# visudo で確かめてから入れ替える。
sudoers = files.put(
    name="/etc/sudoers.d/agent.new",
    src=str(ROOT / "etc/sudoers.d/agent"),
    dest="/etc/sudoers.d/agent.new",
    mode="440",
    user="root",
    group="root",
    _sudo=True,
)
server.shell(
    name="/etc/sudoers.d/agent (visudo で確かめてから)",
    commands=[
        "visudo -cqf /etc/sudoers.d/agent.new"
        " && cp -p /etc/sudoers.d/agent.new /etc/sudoers.d/agent.tmp"
        " && mv /etc/sudoers.d/agent.tmp /etc/sudoers.d/agent"
    ],
    _if=lambda: sudoers.did_change() or not host.get_fact(File, "/etc/sudoers.d/agent"),
    _sudo=True,
)
