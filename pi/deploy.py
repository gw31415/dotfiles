"""wakepi (Raspberry Pi Zero W) の構成。Mac から pyinfra で当てる。dotfiles は Pi には置かない。

    mise run pi:apply --dry     # 差分だけ見る
    mise run pi:apply           # 当てる

当てるのは ama (パスワードなしの sudo を持つセットアップ用のユーザー) として。ama で SSH できることが前提。
権限の分け方:
  agent    AI が VPS から入る。sudo なし・書ける場所なし。入口 agent-gate が許すコマンドだけ動かせる
  homectl  家電の設定と鍵を持つ。sudo なし・ログイン不可・ほかのグループなし
  wakepi   Mac を起こすキーボード /dev/hidg0 に書けるだけ。sudo なし・ログイン不可
  agent は sudo で homectl と wakepi にだけなれる (それぞれ 1 コマンド)。root と ama にはなれない。
ここに書いていないもの (Tuya の鍵 /var/lib/homectl/.config/homectl/homectl.json、HomeKit のペアリング
/var/lib/homectl/.local/share/homectl/homekit/、Tailscale のログイン、Wi-Fi) は秘密か Pi だけが持つ状態なので、
作り直したら手で戻す (下の「作り直す手順」)。

─── 作り直す手順 ──────────────────────────────────────────────────────────
0. Raspberry Pi Imager で Raspberry Pi OS Lite (32-bit) を焼く。ホスト名 wakepi、ユーザー ama、
   SSH は公開鍵のみ (Mac の鍵)、Wi-Fi、国 JP を Imager で設定する。
1. Pi で: sudo apt install -y tailscale (apt の source はこの deploy が置くので、先に 2 を流してもよい)
   ★ sudo tailscale up --hostname=wakepi
2. Mac で: mise run pi:apply
3. リモートウェイク用のカーネル部品 (約 6 分。下の KERNEL_MODULES が無いとこの deploy が止まる):
   Pi で gw31415/wakepi の pi/kernel/build.sh <raspberrypi/linux の SHA> → 再起動
4. ★ homectl の設定: sudo -u homectl homectl light configure < light.json (homectl の README)
5. ★ Apple のホーム: journalctl -u homectl-homekit@homectl | grep コード でペアリングし直す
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

# ─── 専用ユーザー (どちらも sudo なし・ログイン不可) ──────────────────────
# wakepi: Mac を起こすキーボード (/dev/hidg0) に書けるだけ。wake-mac はこのユーザーで動く。
server.group(name="グループ wakepi", group="wakepi", system=True, _sudo=True)
server.user(
    name="ユーザー wakepi",
    user="wakepi",
    group="wakepi",
    system=True,
    shell="/usr/sbin/nologin",
    home="/nonexistent",
    create_home=False,
    _sudo=True,
)
udev = put("etc/udev/rules.d/90-wakepi.rules")
server.shell(
    name="hidg0 に udev の規則を当て直す",
    commands=["udevadm control --reload && udevadm trigger --name-match=hidg0 && udevadm settle"],
    _if=udev.did_change,
    _sudo=True,
)
tmpfiles = put("etc/tmpfiles.d/wakepi.conf")
server.shell(
    name="/run/wakepi を wakepi のものにする",
    # root で動いていたころのファイル (wake-count とロック) も含めて持ち主を変える
    commands=["systemd-tmpfiles --create /etc/tmpfiles.d/wakepi.conf && chown -R wakepi:wakepi /run/wakepi"],
    _if=tmpfiles.did_change,
    _sudo=True,
)

# homectl: 設定・Tuya の鍵・HomeKit のペアリングを持つ。Hue (BlueZ) は D-Bus の既定の policy で
# どのユーザーからも送れるので、bluetooth グループにも入れない。
HOMECTL_HOME = "/var/lib/homectl"
server.group(name="グループ homectl", group="homectl", system=True, _sudo=True)
server.user(
    name="ユーザー homectl",
    user="homectl",
    group="homectl",
    groups=[],
    system=True,
    shell="/usr/sbin/nologin",
    home=HOMECTL_HOME,
    create_home=False,
    _sudo=True,
)
files.directory(
    name=HOMECTL_HOME, path=HOMECTL_HOME, user="homectl", group="homectl", mode="700", _sudo=True
)
# 以前は ama の下にあった。初めての 1 回だけ写す (ama の側は消さない。確かめたら手で消す)。
server.shell(
    name="homectl の設定と HomeKit のペアリングを ama から homectl に写す",
    commands=[
        "systemctl stop homectl-homekit@ama.service || true",
        f"install -d -o homectl -g homectl -m 700 {HOMECTL_HOME}/.config {HOMECTL_HOME}/.local {HOMECTL_HOME}/.local/share",
        f"cp -a /home/ama/.config/homectl {HOMECTL_HOME}/.config/",
        f"if [ -d /home/ama/.local/share/homectl ]; then cp -a /home/ama/.local/share/homectl {HOMECTL_HOME}/.local/share/; fi",
        f"chown -R homectl:homectl {HOMECTL_HOME}",
    ],
    _if=lambda: not host.get_fact(File, f"{HOMECTL_HOME}/.config/homectl/homectl.json")
    and bool(host.get_fact(File, "/home/ama/.config/homectl/homectl.json")),
    _sudo=True,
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
    name="homectl-homekit@ama (ama で動いていたころのもの) を止める",
    service="homectl-homekit@ama.service",
    running=False,
    enabled=False,
    _sudo=True,
)
systemd.service(
    name="homectl-homekit@homectl",
    service="homectl-homekit@homectl.service",
    running=True,
    enabled=True,
    _sudo=True,
)
if homectl:
    systemd.service(
        name="homectl-homekit@homectl を新しい homectl で起動し直す",
        service="homectl-homekit@homectl.service",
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

# sshd 側でも agent を縛る (ForceCommand・転送なし・pty なし)。壊れた設定で ama も入れなくならないよう、
# sshd -t が通ったときだけ置き、ssh を reload する。
sshd_new = files.put(
    name="/etc/ssh/agent.conf.new",
    src=str(ROOT / "etc/ssh/agent.conf"),
    dest="/etc/ssh/agent.conf.new",
    mode="644",
    _sudo=True,
)
server.shell(
    name="/etc/ssh/sshd_config.d/60-agent.conf (sshd -t で確かめてから)",
    commands=[
        "cp /etc/ssh/agent.conf.new /etc/ssh/sshd_config.d/60-agent.conf"
        " && if sshd -t; then systemctl reload ssh; else rm -f /etc/ssh/sshd_config.d/60-agent.conf; exit 1; fi"
    ],
    _if=lambda: sshd_new.did_change() or not host.get_fact(File, "/etc/ssh/sshd_config.d/60-agent.conf"),
    _sudo=True,
)

# agent のセッション (sudo で動く homectl も含む) が使えるメモリとプロセスの上限。HomeKit と wakepi-status を守る。
agent_uid = host.get_fact(Command, "id -u agent 2>/dev/null || true")
if agent_uid:
    limits = files.put(
        name=f"user-{agent_uid}.slice の上限",
        src=StringIO("[Slice]\nMemoryMax=96M\nTasksMax=32\n"),
        dest=f"/etc/systemd/system/user-{agent_uid}.slice.d/limits.conf",
        mode="644",
        _sudo=True,
    )
    systemd.daemon_reload(name="daemon-reload (上限)", _if=limits.did_change, _sudo=True)

# ─── 片付け: 以前の入口 (鍵 2 本・homectl-ssh) ───────────────────────────
for marker in ['command="sudo -n /usr/local/sbin/wake-mac"', 'command="/usr/local/bin/homectl-ssh"']:
    files.line(
        name=f"ama の authorized_keys から {marker} の鍵を外す",
        path="/home/ama/.ssh/authorized_keys",
        line=f".*{marker}.*",
        present=False,
        _sudo=True,
        _sudo_user="ama",
    )
files.link(name="/usr/local/bin/homectl-ssh", path="/usr/local/bin/homectl-ssh", present=False, _sudo=True)

