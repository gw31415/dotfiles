"""raspi-zerow (Raspberry Pi Zero W) の構成。Tailscale SSH で入れるマシン (Mac・OCI) から pyinfra で当てる。dotfiles は Pi には置かない。

    mise run pi:apply --dry     # 差分だけ見る
    mise run pi:apply           # 当てる

当てるのは ama (パスワードなしの sudo を持つセットアップ用のユーザー) として。ama で SSH できることが前提。
AI 用のユーザーは agent 1 つだけ。パスワードなし・シェルなし。入口 agent-gate が
/usr/local/lib/agent/bin/ にあるコマンド (家電ごとの aircon・lamp・mainlight・
printer・presence と wake-mac) だけを動かす。印刷は printer
(文書は SSH の標準入力で渡す。CUPS も mupdf-tools も入れない。printer だけ `mise run pi:homectl` で
MuPDF を静的リンクしてビルドする)。家電の設定と鍵、HomeKit の
ペアリングは agent の下にあり、agent は許可したコマンドの中からしか触れない (cat などは動かせない)。
claude.ai (AI) からは、Pi の中の別ノード iwd-homectl (tailnet-gate) が Tailscale の身元で受け、同じ agent-gate に渡す。
sudo は wake-mac (root) の 1 行だけ。Mac のキーボード /dev/hidg0 には agent は直接書けない。
HomeKit の常駐 (homectl-homekit@agent) は systemd で /dev もシステムも見えないようにして動かす。
ここに書いていないもの (Tuya の鍵 /home/agent/.config/homectl/homectl.json、HomeKit のペアリング
/home/agent/.local/share/homectl/homekit/、Tailscale のログイン、Wi-Fi) は秘密か Pi だけが持つ状態なので、
作り直したら手で戻す (下の「作り直す手順」)。

─── 作り直す手順 ──────────────────────────────────────────────────────────
0. Raspberry Pi Imager で Raspberry Pi OS Lite (32-bit) を焼く。ホスト名 raspi-zerow、ユーザー ama、
   SSH は公開鍵のみ (Mac の鍵)、Wi-Fi、国 JP を Imager で設定する。
1. Pi で: sudo apt install -y tailscale (apt の source はこの deploy が置くので、先に 2 を流してもよい)
   ★ sudo tailscale up --hostname=raspi-zerow (Tailscale SSH は deploy の最後の operation が有効にする)
2. Mac で: mise run pi:apply (Tailscale SSH が有効になるまでは Imager に入れた Mac の鍵で入る。以後は OCI からも当てられる)
3. リモートウェイク用のカーネル部品 (約 6 分。下の KERNEL_MODULES が無いとこの deploy が止まる):
   Pi で gw31415/wakepi の pi/kernel/build.sh <raspberrypi/linux の SHA> → 再起動
4. ★ 家電の設定 (Tuya の鍵) と HomeKit のペアリング: Mac で mise run pi:secrets-restore
   (Cloudflare Secrets Store の控えから戻す。OCI に cf のログインが要る)。控えが無いときは
   sudo -u agent mainlight configure < light.json (homectl の README) と、
   journalctl -u homectl-homekit@agent | grep コード でホームにペアリングし直す。
   家電の設定やペアリングを変えたら Mac で mise run pi:secrets-save。
5. (欠番)
6. (欠番)
7. ★ tailnet-gate (AI 用の入口のノード iwd-homectl): Mac で `mise run pi:tailnet-gate` し、
   mise run pi:apply --data tailnet_gate_bin=~/.cache/tailnet-gate/tailnet-gate-linux-armv6。
   journalctl -u tailnet-gate に出るログイン URL を開いて tailnet に入れ、管理画面で key expiry を切る
   (状態は /var/lib/tailnet-gate。消せばノードを作り直すことになる)
8. ★ 再構築後は OCI から管理用と家電用の SSH ホスト鍵を別々に照合する。MCP の help が
   成功しても OCI の登録は更新されない。手順は config/tailnet-gate/README.md を参照。
   OCI で ssh -F ~/.ssh/config iwd-homectl help が成功し、wake-mac 等が並ぶことを確かめる。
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

# gw31415/wakepi は Go の 1 バイナリ、gw31415/homectl は家電ごとの CLI (どれも Go の 1 バイナリ)。
# Mac で wakepi は `make pi`、homectl は `mise run pi:homectl` (printer は印刷込み) でビルドし、
# `mise run pi:apply --data wakepi_bin=<wakepi-linux-armv6> --data homectl_dist=<homectl の dist/linux-armv6>`
# で渡す。渡さなければ Pi に今あるものをそのまま使う。
WAKEPI_BIN = host.data.get("wakepi_bin")
HOMECTL_DIST = host.data.get("homectl_dist")
# tailnet-gate (config/tailnet-gate、Go + tsnet の 1 バイナリ) は Mac で `mise run pi:tailnet-gate` でビルドし、
# --data tailnet_gate_bin=<できたもの> で渡す。渡さなければ Pi に今あるものをそのまま使う。
TAILNET_GATE_BIN = host.data.get("tailnet_gate_bin")
# Pi に入れる homectl の CLI。/usr/local/bin/ に置く。agent に見せるのは agent/bin のラッパーがあるものだけ
# (homekit は systemd だけが動かす)。
HOMECTL_CMDS = ["aircon", "lamp", "mainlight", "printer", "presence", "homekit"]
# Go にする前の wakepi のスクリプト。片付ける (wake-mac は wakepi へのリンクに置き換える)。
WAKEPI_OLD_SCRIPTS = ["hidgadget.sh", "wakepi-ready-check", "wakepi-status"]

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
# ─── ホスト名 ───────────────────────────────────────────────────────────
# Imager の設定が効かず raspberrypi のまま上がったので手で直した (2026-12-03)。cloud-init を止めて
# 起動のたびに戻されないようにし、/etc/hosts も raspi-zerow にする (sudo の名前解決のため)。
server.hostname(name="ホスト名 raspi-zerow", hostname="raspi-zerow", _sudo=True)
put("etc/hosts")
# tailnet の名前 (MagicDNS) もホスト名に揃える。tailscale up --hostname で付けた名前は OS のホスト名に
# ついてこないので、ずれていたら付け直す (管理画面で手で付けた名前があるとそちらが勝つ)。
if '"Hostname": "raspi-zerow"' not in (host.get_fact(Command, "tailscale debug prefs") or ""):
    server.shell(
        name="tailnet の名前を raspi-zerow にする",
        commands=["tailscale set --hostname=raspi-zerow"],
        _sudo=True,
    )
files.file(name="cloud-init を止める", path="/etc/cloud/cloud-init.disabled", present=True, _sudo=True)

tailscale_list = files.put(
    name="Tailscale の apt source",
    src=str(HERE / "apt/tailscale.list"),
    dest="/etc/apt/sources.list.d/tailscale.list",
    mode="644",
    _sudo=True,
)
# apt update は source を置いたときだけ (Pi Zero では 1 分ほどかかる)。
apt.update(name="apt update", _if=tailscale_list.did_change, _sudo=True)
# 一時 mutool で描いていたころの mupdf-tools を、一緒に入った依存ごと外す (入っているときだけ)。
if host.get_fact(Command, "dpkg-query -W -f '${Status}' mupdf-tools 2>/dev/null || true") == "install ok installed":
    server.shell(
        name="mupdf-tools を外す (homectl に MuPDF を静的リンクしたので要らない)",
        commands=["DEBIAN_FRONTEND=noninteractive apt-get -y purge --autoremove mupdf-tools"],
        _sudo=True,
    )
apt.packages(
    name="パッケージ",
    # python3 は agent-gate、bluez は Hue。印刷は MuPDF を静的リンクした printer だけで動く。
    # tinyproxy は OCI の RustXNG の外向きの通信を家の回線から出す口 (下の「tinyproxy」)。
    packages=["tailscale", "bluez", "python3", "tinyproxy"],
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
if not WAKEPI_BIN and not host.get_fact(File, "/usr/local/sbin/wakepi"):
    raise SystemExit(
        "Pi に /usr/local/sbin/wakepi が無い。gw31415/wakepi で make pi して"
        " --data wakepi_bin=dist/wakepi-linux-armv6 を付けてもう一度"
    )
# wakepi-status が動かしているので上書きできない (Text file busy)。homectl と同じく .new に置いて名前を付け替える。
wakepi_bin = (
    files.put(
        name="/usr/local/sbin/wakepi.new",
        src=WAKEPI_BIN,
        dest="/usr/local/sbin/wakepi.new",
        mode="755",
        _sudo=True,
    )
    if WAKEPI_BIN
    else None
)
if WAKEPI_BIN:
    server.shell(
        name="/usr/local/sbin/wakepi を入れ替える",
        commands=[
            "cmp -s /usr/local/sbin/wakepi.new /usr/local/sbin/wakepi || { cp -p /usr/local/sbin/wakepi.new"
            " /usr/local/sbin/wakepi.tmp && mv /usr/local/sbin/wakepi.tmp /usr/local/sbin/wakepi; }"
        ],
        _sudo=True,
    )
# wake-mac の名前で呼ぶと `wakepi wake` (引数は受け付けない)。sudoers で許すのはこの名前だけ。
# 以前のスクリプト (普通のファイル) が残っていると files.link は止まるので、ln -sf で置き換える。
if host.get_fact(Command, "readlink /usr/local/sbin/wake-mac || true") != "/usr/local/sbin/wakepi":
    server.shell(
        name="/usr/local/sbin/wake-mac → wakepi",
        commands=["ln -sf /usr/local/sbin/wakepi /usr/local/sbin/wake-mac"],
        _sudo=True,
    )
for name in WAKEPI_OLD_SCRIPTS:
    files.file(name=f"以前の /usr/local/sbin/{name} を消す", path=f"/usr/local/sbin/{name}", present=False, _sudo=True)
wakepi_conf = put("etc/wakepi/wakepi.conf")  # wakepi status は起動時に読むので、変わったら起動し直す

# ─── homectl (家電ごとの CLI) ─────────────────────────────────────────────
if HOMECTL_DIST:
    missing = [c for c in HOMECTL_CMDS if not (Path(HOMECTL_DIST) / c).is_file()]
    if missing:
        raise SystemExit(f"{HOMECTL_DIST} に {', '.join(missing)} が無い。mise run pi:homectl でビルドしてもう一度")
elif not host.get_fact(File, "/usr/local/bin/homekit"):
    raise SystemExit(
        "Pi に homectl の CLI (/usr/local/bin/aircon など) が無い。mise run pi:homectl して"
        " --data homectl_dist=<homectl>/dist/linux-armv6 を付けてもう一度"
    )
# 動いているもの (HomeKit の常駐) は上書きできない (Text file busy) ので、.new に置いて名前を付け替える。
homectl_changed = {}
for cmd in HOMECTL_CMDS if HOMECTL_DIST else []:
    new = files.put(
        name=f"/usr/local/bin/{cmd}.new",
        src=str(Path(HOMECTL_DIST) / cmd),
        dest=f"/usr/local/bin/{cmd}.new",
        mode="755",
        _sudo=True,
    )
    homectl_changed[cmd] = new
    server.shell(
        name=f"/usr/local/bin/{cmd} を入れ替える",
        commands=[
            f"cmp -s /usr/local/bin/{cmd}.new /usr/local/bin/{cmd} || {{ cp -p /usr/local/bin/{cmd}.new"
            f" /usr/local/bin/{cmd}.tmp && mv /usr/local/bin/{cmd}.tmp /usr/local/bin/{cmd}; }}"
        ],
        _sudo=True,
    )

# ─── agent (AI が VPS から入る、ただ 1 つのユーザー) ─────────────────────
#   (OCI から) ssh -F ~/.ssh/config iwd-homectl aircon status  → iwd-homectl ノード (tailnet-gate) 経由
server.user(
    name="ユーザー agent",
    user="agent",
    home="/home/agent",
    shell="/bin/sh",  # sshd が ForceCommand を `sh -c` で動かすのに要る。対話シェルにはならない
    create_home=False,
    ensure_home=False,  # 既定の True だと毎回 /home/agent を agent のものにし、下で root に戻す往復になる
    _sudo=True,
)
# ホームは root のもの。agent のものは homectl の設定 (.config) と状態 (.local) だけ。
# agent に SSH の鍵は無い。AI は iwd-homectl ノード (tailnet-gate) から、Tailscale の身元で入る。
files.directory(name="/home/agent", path="/home/agent", user="root", group="root", mode="755", _sudo=True)
files.directory(name="/home/agent/.ssh (鍵は使わない)", path="/home/agent/.ssh", present=False, _sudo=True)
for d in ["/home/agent/.config", "/home/agent/.local", "/home/agent/.local/share"]:
    files.directory(name=d, path=d, user="agent", group="agent", mode="700", _sudo=True)
# 以前は ama の下にあった。初めての 1 回だけ写す (ama の側は消さない。確かめたら手で消す)。
# agent のホームは ama から読めないので、あるかどうかは sudo で確かめる。
server.shell(
    name="homectl の設定と HomeKit のペアリングを ama から agent に写す",
    commands=[
        "systemctl stop homectl-homekit@ama.service || true",
        "cp -a /home/ama/.config/homectl /home/agent/.config/",
        "if [ -d /home/ama/.local/share/homectl ]; then cp -a /home/ama/.local/share/homectl /home/agent/.local/share/; fi",
        "chown -R agent:agent /home/agent/.config /home/agent/.local",
    ],
    _if=lambda: not host.get_fact(File, "/home/agent/.config/homectl/homectl.json", _sudo=True)
    and bool(host.get_fact(File, "/home/ama/.config/homectl/homectl.json")),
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
# sudo は wake-mac の 1 行だけ。壊れた sudoers を置くと ama の sudo も止まるので、"." 付きの名前
# (sudo は読まない) で置いて visudo で確かめてから入れ替える。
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
    _if=lambda: sudoers.did_change() or not host.get_fact(File, "/etc/sudoers.d/agent", _sudo=True),
    _sudo=True,
)

# ─── tailnet-gate (AI 用の入口だけのノード iwd-homectl) ──────────────────
if not TAILNET_GATE_BIN and not host.get_fact(File, "/usr/local/bin/tailnet-gate", _sudo=True):
    raise SystemExit("Pi に /usr/local/bin/tailnet-gate が無い。--data tailnet_gate_bin=<ファイル> を付けてもう一度")
tailnet_gate_bin = (
    files.put(
        name="/usr/local/bin/tailnet-gate.new",
        src=str(Path(TAILNET_GATE_BIN).expanduser()),
        dest="/usr/local/bin/tailnet-gate.new",
        mode="755",
        _sudo=True,
    )
    if TAILNET_GATE_BIN
    else None
)
if TAILNET_GATE_BIN:
    server.shell(
        name="/usr/local/bin/tailnet-gate を入れ替える",
        commands=[
            "cmp -s /usr/local/bin/tailnet-gate.new /usr/local/bin/tailnet-gate || { cp -p /usr/local/bin/tailnet-gate.new"
            " /usr/local/bin/tailnet-gate.tmp && mv /usr/local/bin/tailnet-gate.tmp /usr/local/bin/tailnet-gate; }"
        ],
        _sudo=True,
    )

# ─── systemd ─────────────────────────────────────────────────────────────
units = [
    put("etc/systemd/system/hidgadget.service"),
    put("etc/systemd/system/wakepi-status.service"),
    put("etc/systemd/system/homectl-homekit@.service"),
    put("etc/systemd/system/bluetooth-unblock.service"),
    put("etc/systemd/system/tailnet-gate.service"),
]
systemd.daemon_reload(_if=lambda: any(u.did_change() for u in units), _sudo=True)
systemd.service(name="hidgadget", service="hidgadget.service", enabled=True, _sudo=True)
systemd.service(
    name="wakepi-status",
    service="wakepi-status.service",
    running=True,
    enabled=True,
    _sudo=True,
)
systemd.service(
    name="wakepi-status を新しい wakepi で起動し直す",
    service="wakepi-status.service",
    restarted=True,
    _if=lambda: units[1].did_change() or wakepi_conf.did_change() or bool(wakepi_bin and wakepi_bin.did_change()),
    _sudo=True,
)
systemd.service(
    name="homectl-homekit@ama (ama で動いていたころのもの) を止める",
    service="homectl-homekit@ama.service",
    running=False,
    enabled=False,
    _sudo=True,
)
systemd.service(
    name="homectl-homekit@agent",
    service="homectl-homekit@agent.service",
    running=True,
    enabled=True,
    _sudo=True,
)
homekit_bin = homectl_changed.get("homekit")
systemd.service(
    name="homectl-homekit@agent を新しい homekit で起動し直す",
    service="homectl-homekit@agent.service",
    restarted=True,
    _if=lambda: units[2].did_change() or bool(homekit_bin and homekit_bin.did_change()),
    _sudo=True,
)
# サブコマンド式だったころの 1 本の homectl を片付ける (HomeKit が homekit で動き出してから)。
# hue・light は名前を lamp・mainlight に変える前に一度入ったもの。
for name in ["homectl", "hue", "light"]:
    path = f"/usr/local/bin/{name}"
    files.file(name=f"以前の {path} を消す", path=path, present=False, _sudo=True)
    path = f"/usr/local/bin/{name}.new"
    files.file(name=f"以前の {path} を消す", path=path, present=False, _sudo=True)
systemd.service(
    name="bluetooth-unblock", service="bluetooth-unblock.service", running=True, enabled=True, _sudo=True
)
# 2026-12-04 に試して中止した iBeacon (homectl の beacon、試した記録は homectl の docs/ibeacon-trial.md) を片付ける。
if host.get_fact(File, "/etc/systemd/system/homectl-beacon@.service"):
    systemd.service(
        name="homectl-beacon@agent を止める (iBeacon は中止)",
        service="homectl-beacon@agent.service",
        running=False,
        enabled=False,
        _sudo=True,
    )
    files.file(
        name="/etc/systemd/system/homectl-beacon@.service を消す",
        path="/etc/systemd/system/homectl-beacon@.service",
        present=False,
        _sudo=True,
    )
    systemd.daemon_reload(name="daemon-reload (beacon を消した)", _sudo=True)
for path in ["/usr/local/bin/beacon", "/usr/local/bin/beacon.new"]:
    files.file(name=f"以前の {path} を消す", path=path, present=False, _sudo=True)
server.shell(
    name="homectl の設定から beacon (UUID) を外す",
    commands=[
        "python3 -I -c 'import json,os;p=\"/home/agent/.config/homectl/homectl.json\";c=json.load(open(p));"
        "c.pop(\"beacon\",None);t=p+\".tmp\";open(t,\"w\").write(json.dumps(c,indent=2,ensure_ascii=False)+\"\\n\");"
        "os.chmod(t,0o600);os.chown(t,os.stat(p).st_uid,os.stat(p).st_gid);os.replace(t,p)'"
    ],
    _if=lambda: "beacon"
    in (host.get_fact(Command, "grep -o '\"beacon\"' /home/agent/.config/homectl/homectl.json || true", _sudo=True) or ""),
    _sudo=True,
)
systemd.service(name="bluetooth", service="bluetooth.service", running=True, enabled=True, _sudo=True)
systemd.service(name="tailnet-gate", service="tailnet-gate.service", running=True, enabled=True, _sudo=True)
systemd.service(
    name="tailnet-gate を新しいバイナリで起動し直す",
    service="tailnet-gate.service",
    restarted=True,
    _if=lambda: units[4].did_change() or bool(tailnet_gate_bin and tailnet_gate_bin.did_change()),
    _sudo=True,
)

# ─── tinyproxy (OCI の RustXNG の検索を家の回線から出す口) ─────────────────
# OCI の squid (oci/squid/squid.conf) が tailnet の raspi-zerow:8888 に送ってくる。Pi が落ちていれば
# squid が OCI から直接出すので、ここが止まっても検索は止まらない。tailnet からだけ受ける (設定の Allow)。
tinyproxy_files = [
    put("etc/tinyproxy/tinyproxy.conf"),
    put("etc/systemd/system/tinyproxy.service.d/limits.conf"),
]
systemd.daemon_reload(name="daemon-reload (tinyproxy)", _if=tinyproxy_files[1].did_change, _sudo=True)
systemd.service(name="tinyproxy", service="tinyproxy.service", running=True, enabled=True, _sudo=True)
systemd.service(
    name="tinyproxy を新しい設定で起動し直す",
    service="tinyproxy.service",
    restarted=True,
    _if=lambda: any(f.did_change() for f in tinyproxy_files),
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

# agent の SSH のセッション (homectl も含む) が使えるメモリとプロセスの上限。HomeKit と wakepi-status を守る。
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


# ─── Tailscale の出口ノード ────────────────────────────────────────────
# 端末の Tailscale で raspi-zerow を出口ノードに選ぶと、その端末の通信を家の回線から出せるようにする。
# ここでは「選べる」状態にするだけで、どの端末にも使わせない。出口ノードとして名乗ったものは
# 管理画面 (Machines の raspi-zerow → Edit route settings → Use as exit node) で承認が要ることがある
# (tailnet の policy の autoApprovers に無ければ要る)。転送の sysctl を先に入れる。
sysctl_conf = put("etc/sysctl.d/99-tailscale.conf")
server.shell(
    name="転送の sysctl を読み込む",
    commands=["sysctl -p /etc/sysctl.d/99-tailscale.conf"],
    _if=sysctl_conf.did_change,
    _sudo=True,
)
if "0.0.0.0/0" not in (host.get_fact(Command, "tailscale debug prefs") or ""):
    server.shell(
        name="出口ノードとして名乗る",
        commands=["tailscale set --advertise-exit-node"],
        _sudo=True,
    )


# ─── Tailscale SSH (最後に) ───────────────────────────────────────────
# Mac の Secure Enclave の鍵が無くても、tailnet の Ama のログインの機器から ama で入れるようにする。
# 有効にすると tailnet から 22 番に来た接続は sshd ではなく Tailscale が受け、誰がどのユーザーで
# 入れるかは policy の ssh の行だけで決まる (管理画面。今は action check・users ["ama"]。agent を
# 入れると agent-gate の制限を通らないシェルになるので、足さない)。AI (agent) の入口は別ノード iwd-homectl。
# この deploy 自体が tailnet の SSH の上で動いているので、切り替えは終わってから少し遅らせて行う。
if '"RunSSH": true' not in (host.get_fact(Command, "tailscale debug prefs") or ""):
    server.shell(
        name="Tailscale SSH を有効にする (5 秒後)",
        commands=["systemd-run --on-active=5 tailscale set --ssh --accept-risk=lose-ssh"],
        _sudo=True,
    )
