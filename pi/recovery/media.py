"""Mac での SD 準備。明示的に選んだ物理カード以外は開かない。"""

from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
import getpass
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import time

from hosts import LAN, PI, confirm, fingerprint, register, report, run
from pi_target import require, Stop

HOME = Path.home()
VOLUMES = Path("/Volumes")
WORK = HOME / "Library/Application Support/WakePi Recovery"
OS_NAME = "2026-12-15-raspios-trixie-armhf-lite.img.xz"
OS_URL = "https://downloads.raspberrypi.com/raspios_lite_armhf/images/raspios_lite_armhf-2026-12-15/" + OS_NAME
OS_SHA = "7cbc5c667af38696236ae39401435d753fcfbb789e4607749383d66de36352e3"
IMAGER_ID = 'anchor apple generic and identifier "com.raspberrypi.rpi-imager" and certificate leaf[subject.OU] = "8RDZTRXE62"'


def disk_info(device):
    require(re.fullmatch(r"/dev/disk[1-9]\d*", device), "物理カード全体の名前（/dev/disk番号）が必要")
    info = plistlib.loads(run(["diskutil", "info", "-plist", device]))
    require(info.get("DeviceNode") == device and info.get("DeviceIdentifier") == device[5:] and
            info.get("WholeDisk", info.get("Whole")) is True and
            info.get("Internal") is False and info.get("RemovableMedia") is True and
            info.get("Writable") is True and info.get("VirtualOrPhysical") == "Physical" and
            info.get("BusProtocol") in {"USB", "Secure Digital"} and
            re.search(r"(?i)(?:\bsd[xhc]*\b|card|reader|crw)", info.get("MediaName", "") + " " + info.get("IORegistryEntryName", "")) and
            7000000000 <= info.get("TotalSize", 0) <= 128 * 1024**3,
            "外付け・取外し可能な物理 SD カードに限定。書き込まない")
    layout = plistlib.loads(run(["diskutil", "list", "-plist", device]))["AllDisksAndPartitions"]
    require(len(layout) == 1 and layout[0].get("DeviceIdentifier") == info.get("DeviceIdentifier") and
            not any("Apple" in p.get("Content", "") for p in layout[0].get("Partitions", [])),
            "別の媒体または Apple のボリュームを検出")
    # DeviceTreePath はカード交換後も同じリーダーを指す。IOMedia の生存期間ごとの ID も固定する。
    entries = plistlib.loads(run(["ioreg", "-a", "-r", "-c", "IOMedia"]))
    media = [m for m in entries if m.get("BSD Name") == device[5:] and m.get("Whole") is True
             and m.get("Removable") is True and m.get("Writable") is True and m.get("Size") == info["TotalSize"]]
    require(len(media) == 1 and isinstance(media[0].get("IORegistryEntryID"), int)
            and media[0]["IORegistryEntryID"] > 0, "媒体の個体を確認できない")
    return (device, info["MediaName"], info["TotalSize"], info["IORegistryEntryName"],
            info["DeviceTreePath"], info.get("MediaUUID"), media[0]["IORegistryEntryID"])


def official_image():
    image = WORK / OS_NAME
    if not image.exists():
        report("公式の Raspberry Pi OS Lite 32-bit を取得")
        with tempfile.TemporaryDirectory(dir=WORK) as tmp:
            part = Path(tmp, OS_NAME)
            run(["curl", "-fL", "--proto", "=https", "--proto-redir", "=https",
                 "--retry", "2", "-o", part, OS_URL], live=True, timeout=2400)
            verify_image(part)
            os.link(part, image)
    verify_image(image)
    return image


def verify_image(path):
    require(path.is_file() and not path.is_symlink(), "OS イメージが通常ファイルでない")
    with path.open("rb") as f:
        require(hashlib.file_digest(f, "sha256").hexdigest() == OS_SHA, "配布元と OS イメージの SHA-256 が異なる")


def imager():
    for root in [Path("/Applications"), WORK]:
        app = root / "Raspberry Pi Imager.app"
        exe = app / "Contents/MacOS/rpi-imager"
        if exe.exists():
            run(["codesign", "--verify", "--strict", "-R=" + IMAGER_ID, app], purpose="Imager の署名検証")
            require(b"--cloudinit-userdata" in run([exe, "--cli", "--help"]), "Imager 2.x が必要")
            return exe
    raise Stop("公式の Raspberry Pi Imager 2.x を Applications に入れて再開")


def raw_read(device):
    return ["/usr/bin/sudo", "/bin/dd", "if=" + device.replace("/dev/disk", "/dev/rdisk"), "bs=4m"]


def verify_source(device, size, digest):
    # 2 回目以降の読み取りも上限を設け、抜けたカードの I/O で待ち続けない。
    deadline, total, sha = time.monotonic() + 7200, 0, hashlib.sha256()
    with subprocess.Popen(raw_read(device), stdout=subprocess.PIPE) as proc:
        try:
            while True:
                remaining = deadline - time.monotonic()
                require(remaining > 0 and select.select([proc.stdout], [], [], min(120, remaining))[0],
                        "元カードの読み取りが停止。書き込まない")
                part = os.read(proc.stdout.fileno(), 4 * 1024**2)
                if not part:
                    break
                sha.update(part)
                total += len(part)
            require(proc.wait(timeout=10) == 0 and total == size and sha.hexdigest() == digest,
                    "元カードとバックアップが不一致。書き込まない")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)


def fingerprint_file(path):
    meta = path.lstat()
    require(stat.S_ISREG(meta.st_mode) and meta.st_uid == os.getuid() and meta.st_nlink == 1,
            "退避ファイルの形式または所有者が変わった")
    return meta.st_dev, meta.st_ino, meta.st_size, meta.st_mtime_ns, meta.st_ctime_ns


@dataclass(frozen=True)
class Copy:
    image: Path
    digest: str
    image_id: tuple
    sum_id: tuple

    @property
    def checksum(self):
        return Path(str(self.image) + ".sha256")

    def verify_paths(self):
        require(self.image_id == fingerprint_file(self.image)
                and self.sum_id == fingerprint_file(self.checksum), "退避ファイルが移動・更新された")

    @contextmanager
    def guard(self, size):
        self.verify_paths()
        with self.image.open("rb") as saved, self.checksum.open("rb") as proof:
            for stream, expected in ((saved, self.image_id), (proof, self.sum_id)):
                fd = os.fstat(stream.fileno())
                require((fd.st_dev, fd.st_ino) == expected[:2], "退避ファイルがすり替わった")
            require(self.image_id[2] == size and hashlib.file_digest(saved, "sha256").hexdigest() == self.digest
                    and proof.read() == f"{self.digest}  {self.image.name}\n".encode(),
                    "退避ファイルまたは照合記録が不一致")
            self.verify_paths()
            yield


def sync_dir():
    directory = os.open(WORK, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def backup(device, size):
    require(shutil.disk_usage(WORK).free >= size + 256 * 1024**2, "元カードの保存容量が不足")
    run(["diskutil", "unmountDisk", device], live=True)
    out = WORK / ("wakepi-original-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".cdr")
    part = out.with_suffix(".partial")
    report(f"元カードを保存・全バイト照合中: {out}")
    with part.open("xb") as dst:
        os.fchmod(dst.fileno(), 0o600)
        subprocess.run(raw_read(device), stdout=dst, timeout=7200, check=True)
        dst.flush()
        os.fsync(dst.fileno())
    require(part.stat().st_size == size, "バックアップのサイズが異なる")
    with part.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    verify_source(device, size, digest)
    part.chmod(0o400)
    os.link(part, out)
    part.unlink()
    checksum = Path(str(out) + ".sha256")
    with checksum.open("x") as f:
        f.write(f"{digest}  {out.name}\n")
        f.flush()
        os.fsync(f.fileno())
    sync_dir()
    report("バックアップと元カードのサイズ・SHA-256 一致")
    return Copy(out, digest, fingerprint_file(out), fingerprint_file(checksum))


def cloud_files(pub, ssid, password, ticket=None):
    require(1 <= len(ssid.encode()) <= 32 and ssid.isprintable(), "Wi-Fi 名が不正")
    require(8 <= len(password) <= 63 and password.isascii() and password.isprintable(), "WPA2 パスフレーズが不正")
    require(len(pub.splitlines()) == 1 and len(pub.split()) >= 2, "Mac の SSH 公開鍵を確認")
    key = " ".join(pub.split()[:2])
    require(re.fullmatch(r"(?:sk-ecdsa-sha2-nistp256@openssh.com|ecdsa-sha2-nistp256|ssh-ed25519) [a-zA-Z0-9+/]+=*", key),
            "公開鍵の形式が想定外")
    user = dict(name="ama", groups=["sudo", "adm"],
                shell="/bin/bash", lock_passwd=True, sudo="ALL=(ALL) NOPASSWD:ALL", ssh_authorized_keys=[key])
    general = dict(hostname=PI, manage_etc_hosts=True, timezone="Asia/Tokyo", users=[user],
                   ssh_pwauth=False, runcmd=[["systemctl", "enable", "--now", "ssh"]])
    # パスワードをロックした初回でも、物理経路だけで sshd 公開鍵を照合できるようにする。
    public = "/etc/ssh/ssh_host_ed25519_key.pub"
    if ticket:
        require(re.fullmatch(r"wakepi-[0-9a-f]{24}\.txt", ticket), "公開鍵受け渡し名が不正")
        dest = "/boot/firmware/" + ticket
        general["runcmd"].append(["sh", "-ec", f"mountpoint -q /boot/firmware; cp {public} {dest}; sync"])
        general["power_state"] = {"mode": "poweroff", "delay": 1, "timeout": 300,
                                  "condition": ["test", "-s", dest]}
    else:
        general["runcmd"].append(["sh", "-ec", f"mkdir -p /etc/issue.d; ssh-keygen -lf {public} -E sha256 > /etc/issue.d/wakepi.issue; "
                                  "cat /etc/issue.d/wakepi.issue > /dev/tty1"])
    # WPA2 の PSK は SSID 依存。平文を一時ファイルや bootfs に残さない。
    psk = hashlib.pbkdf2_hmac("sha1", password.encode(), ssid.encode(), 4096, 32).hex()
    wlan = {"dhcp4": True, "regulatory-domain": "JP", "access-points": {ssid: {"password": psk}}}
    network = {"network": {"version": 2, "wifis": {"wlan0": wlan}}}
    return "#cloud-config\n" + json.dumps(general) + "\n", json.dumps(network, ensure_ascii=False) + "\n"


def interrupted_write(*, retry=False):
    writing = WORK / "pending-write.json"
    if not os.path.lexists(writing):
        return None
    token = fingerprint_file(writing)
    proof = json.loads(writing.read_bytes())
    require(not os.path.lexists(WORK / "pending-key.json"), "作成中と検証済みの控えが重複。SD を変更しない")
    require(re.fullmatch(r"wakepi-original-\d{8}-\d{6}\.cdr", proof["backup"]), "退避の記録が不正")
    report("Imager の検証記録なし。起動せず、実行中なら書き込みが終わるまで抜かない")
    report("以前の退避は保持: " + str(WORK / proof["backup"]))
    if proof["file"]:
        report("今回の公開鍵受け渡し名: " + proof["file"])
    # bootfs の一致は作成対象の手がかりにすぎず、OS 全体の検証の代わりにはならない。
    matches = 0
    for folder in VOLUMES.glob("bootfs*"):
        cfg = folder / "user-data"
        if folder.is_symlink() or cfg.is_symlink() or not cfg.is_file() or cfg.stat().st_size > 65536:
            continue
        if hashlib.sha256(cfg.read_bytes()).hexdigest() == proof["user_sha256"]:
            matches += 1
    report(f"今回の初期設定と一致する bootfs: {matches} 件")
    require(retry, "検証済みとは扱わない。Imager 終了後に 1: SD から再構築 で再作成")
    confirm("Imager が終了し、未検証の作成をやり直す場合のみ 再作成 と入力", "再作成")
    return token


def remember_ticket(ticket, disk, user, backup_name, retry=None):
    # 書き込みが始まってから控えを作ると、強制終了時に LAN 認証へ飛んでしまう。
    writing = WORK / "pending-write.json"
    with tempfile.NamedTemporaryFile(mode="w", dir=WORK, delete=False) as f:
        tmp = Path(f.name)
        try:
            json.dump({"file": ticket, "media": disk[1], "size": disk[2], "backup": backup_name,
                       "user_sha256": hashlib.sha256(user.encode()).hexdigest()}, f)
            f.flush()
            os.fsync(f.fileno())
            if retry is None:
                os.link(tmp, writing)
            else:
                require(fingerprint_file(writing) == retry, "未検証の記録が変わった")
                os.replace(tmp, writing)
        finally:
            tmp.unlink(missing_ok=True)
    sync_dir()
    return fingerprint_file(writing)


def mark_verified(token):
    writing = WORK / "pending-write.json"
    marker = WORK / "pending-key.json"
    require(not os.path.lexists(marker) and fingerprint_file(writing) == token, "作成中の記録が変わった")
    os.rename(writing, marker)
    sync_dir()


def receive_key():
    interrupted_write()
    marker = WORK / "pending-key.json"
    if not os.path.lexists(marker):
        return
    token = fingerprint_file(marker)
    proof = json.loads(marker.read_bytes())
    ticket = proof["file"]
    if ticket is None:
        confirm("HDMI 画面を接続し、カードを Pi に差し Mac のデータ端子に接続後、接続済 と入力", "接続済")
        require(fingerprint_file(marker) == token, "照合の控えが処理中に変わった")
        marker.unlink()
        sync_dir()
        return
    require(re.fullmatch(r"wakepi-[0-9a-f]{24}\.txt", ticket), "控えた公開鍵ファイル名が不正")
    report("未起動ならカードを Pi に差して起動。初回だけ公開鍵を SD に書いて OS が自動停止する")
    report("今回の SD の受け渡し: bootfs/" + ticket)
    report("初回起動後は自動停止を待つ。消灯や通信断だけでは停止を判断しない")
    report("ACT の長い点滅なし・短い点滅 10 回（HALT）を確認し、10 秒以上待って給電を外す")
    report("確認できないときは抜かない。通電中は SD を取り出さない。上限 15 分")
    report("停止確認後に給電を外し、SD を Mac に戻したら 再接続 と入力")
    require(select.select([sys.stdin], [], [], 900)[0], "停止未確認。SD は抜かず別の画面で状態を確認")
    confirm("停止と再接続の確認", "再接続")
    matches = [d / ticket for d in VOLUMES.glob("bootfs*") if (d / ticket).is_file()]
    require(len(matches) == 1, "作成した SD から初回の公開鍵を確認できない")
    file = matches[0]
    info = plistlib.loads(run(["diskutil", "info", "-plist", file.parent]))
    device = "/dev/" + info["ParentWholeDisk"]
    require(not file.is_symlink() and not file.parent.is_symlink() and file.stat().st_size < 1024
            and disk_info(device)[1:3] == (proof["media"], proof["size"]), "受け渡し媒体が不一致")
    key = " ".join(file.read_text().split()[:2])
    require(key.startswith("ssh-ed25519 "), "SD 上の公開鍵種別が不正")
    run(["ssh-keygen", "-lf", file], purpose="SD 上の公開鍵形式")
    report("SD から実機の公開指紋を確認: " + fingerprint(key))
    register(LAN, {key})
    run(["diskutil", "eject", device], live=True)
    require(fingerprint_file(marker) == token, "照合の控えが処理中に変わった")
    marker.unlink()
    sync_dir()
    confirm("Pi へ SD を差し戻し給電後、接続済 と入力", "接続済")


def prepare(device):
    require(sys.platform == "darwin" and sys.stdin.isatty() and sys.stdout.isatty(),
            "SD 作成は本人の Mac の端末で実行")
    require(not os.path.lexists(WORK / "pending-key.json"), "SD の公開鍵受け渡しが未完。--resume で再開")
    disk = disk_info(device)
    report(f"対象: {device} {disk[1]} {disk[2]:,} bytes（作成完了まで抜かない）")
    proof = input("初回鍵の照合: 1: HDMI 画面を接続済み / 2: 画面なし、初回に SD を 1 往復 > ").strip()
    require(proof in {"1", "2"}, "物理的な照合経路が必要。カードへの書き込みは行っていない")
    ticket = "wakepi-" + secrets.token_hex(12) + ".txt" if proof == "2" else None
    WORK.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not WORK.is_symlink() and WORK.stat().st_uid == os.getuid(), "保存先の所有者を確認")
    require(not WORK.stat().st_mode & 0o077, "保存先は本人だけ読み書き可能にする")
    retry = interrupted_write(retry=True)
    exe, image = imager(), official_image()
    pub = HOME / ".ssh/id_ecdsa_sk.pub"
    run(["ssh-keygen", "-lf", pub], purpose="Mac の復旧用公開鍵を確認")
    ssid = input("2.4 GHz Wi-Fi 名（ローカル入力）: ")
    user, network = cloud_files(pub.read_text(), ssid, getpass.getpass("WPA2 パスフレーズ（非表示）: "), ticket)
    run(["/usr/bin/sudo", "-v"], live=True, purpose="カード読み取りに必要な本人認証")
    confirm("アンマウントして全量を保存する場合は " + device, device)
    require(disk_info(device) == disk, "媒体が変わった")
    saved = backup(device, disk[2])
    with tempfile.TemporaryDirectory(dir=WORK) as tmp:
        u, n = Path(tmp, "user-data"), Path(tmp, "network-config")
        u.write_text(user)
        n.write_text(network)
        confirm(f"このカードだけを消去・再作成する場合は ERASE {device}", "ERASE " + device)
        verify_image(image)
        require(disk_info(device) == disk, "媒体が変わった")
        with saved.guard(disk[2]):
            verify_source(device, disk[2], saved.digest)
            token = remember_ticket(ticket, disk, user, saved.image.name, retry)
            require(disk_info(device) == disk, "書き込み直前に媒体が変わった")
            saved.verify_paths()
            run([exe, "--cli", "--quiet", "--cloudinit-userdata", u, "--cloudinit-networkconfig", n,
                 image, device], timeout=5400, purpose="Imager の書き込み／検証（対象カードと macOS の権限を確認）")
            mark_verified(token)
    report("書き込み・Imager 検証完了。Imager に一時付与した権限は戻せる")
    return receive_key()
