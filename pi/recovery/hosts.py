"""復旧中のコマンド入出力と公開ホスト鍵の照合。"""

import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile

from pi_target import Stop, require

HERE = Path(__file__).resolve().parent
PI, GATE, LAN = "raspi-zerow", "iwd-homectl", "raspi-zerow.local"
OCI = "ubuntu@oci-ama-private-work"
SSH = ["/usr/bin/ssh", "-oStrictHostKeyChecking=yes", "-oUpdateHostKeys=no",
       "-oConnectTimeout=10", "-oServerAliveInterval=15", "-oServerAliveCountMax=3"]
MANAGE = SSH + ["ama@" + PI]
APPLIANCES = SSH + ["-F", str(Path.home() / ".ssh/config"), GATE]
TARGET = (HERE / "pi_target.py").read_text()


def report(msg):
    print(msg, flush=True)


def confirm(prompt, answer):
    require(sys.stdin.isatty() and sys.stdout.isatty(), "確認が必要。本人の端末から再開")
    require(input(prompt + " > ").strip() == answer, "確認できないため中断")


def run(cmd, *, data=None, timeout=60, live=False, purpose=None):
    # 既定では子プロセスの引数・stdout・stderr を例外や進捗に混ぜない。
    p = subprocess.run([str(a) for a in cmd], input=data, timeout=timeout,
                       stdout=None if live else subprocess.PIPE,
                       stderr=None if live else subprocess.PIPE)
    if p.returncode:
        reason = purpose or Path(cmd[0]).name
        if p.stderr:
            errors = p.stderr.decode(errors="replace").splitlines()
            for line in errors:
                if line.startswith("Pi: "):
                    raise Stop(line)
                if "https://login.tailscale.com/" in line:
                    raise Stop("Tailscale SSH の再認可が必要。この端末で ssh ama@raspi-zerow true を確認")
        raise Stop(f"{reason} 失敗 (exit {p.returncode})")
    return p.stdout or b""


def call(cmd, **kwargs):
    return run(cmd, **kwargs).decode().strip()


def json_call(cmd, **kwargs):
    return json.loads(run(cmd, **kwargs))


def target(*args, data=None, admin=False):
    user = [] if admin else ["-u", "agent"]
    cmd = ["sudo", "-n", *user, "python3", "-I", "-c", TARGET, *args]
    return call(MANAGE + [shlex.join(cmd)], data=data, timeout=140, purpose="Pi " + args[0])


def blob(key):
    fields = key.split()
    require(len(fields) >= 2 and fields[0] in ("ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"),
            "未知の SSH ホスト鍵の形式")
    raw = base64.b64decode(fields[1], validate=True)
    require(len(raw) > 4 and raw[4:4+int.from_bytes(raw[:4], "big")].decode() == fields[0],
            "ホスト鍵の型が不一致")
    return raw


def fingerprint(key):
    return "SHA256:" + base64.b64encode(hashlib.sha256(blob(key)).digest()).decode().rstrip("=")


def matching(name, host):
    if not name.startswith("|1|"):
        return name.lower() == host
    _, _, salt, expected = name.split("|")
    actual = hmac.digest(base64.b64decode(salt, validate=True), host.encode(), "sha1")
    return hmac.compare_digest(actual, base64.b64decode(expected, validate=True))


def new_hosts(old, host, keys, /, *, verify_only=False):
    require(host in (LAN, PI, GATE) and keys, "登録先または鍵が不正")
    for key in keys:
        blob(key)
    kept, seen = [], set()
    for line in old.splitlines(keepends=True):
        fields = line.split()
        if not fields or fields[0].startswith("#"):
            kept.append(line)
            continue
        marker = fields[0].startswith("@")
        names = fields[int(marker)].split(",")
        rest = [name for name in names if not matching(name, host)]
        if len(rest) == len(names):
            kept.append(line)
            continue
        require(not marker and len(fields) >= 3, "特殊な既存登録。自動更新を中断")
        existing = " ".join(fields[1:3])
        if existing in keys:
            kept.append(line)
            seen.add(existing)
        elif rest:
            kept.append(line.replace(fields[0], ",".join(rest), 1))
    if verify_only:
        require(seen and "".join(kept) == old, host + " の登録済みホスト鍵に過不足")
        return old
    out = "".join(kept)
    for key in sorted(keys - seen):
        out += ("\n" if out and not out.endswith("\n") else "") + f"{host} {key}\n"
    return out


def register(host, keys, check=False):
    root = Path.home() / ".ssh"
    path = root / ("known_hosts.iwd-homectl" if host == GATE else "known_hosts")
    require(not path.is_symlink() and not root.is_symlink(), "SSH 登録がリンク。自動更新を中断")
    present = path.exists()
    meta = path.stat() if present else None
    if present:
        require(path.is_file() and meta.st_uid == os.geteuid() and not meta.st_mode & 0o022,
                "SSH 登録の所有者または権限が不正")
    old = path.read_bytes() if present else b""
    updated = new_hosts(old.decode("utf8", "surrogateescape"), host, keys, verify_only=check).encode("utf8", "surrogateescape")
    if old == updated:
        return
    require(not check, host + " のホスト鍵の再照合・登録が必要")
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(updated)
            f.flush()
            if present:
                os.fchmod(f.fileno(), meta.st_mode & 0o777)
            os.fsync(f.fileno())
            require(not path.is_symlink() and (path.read_bytes() == old if present else not path.exists()),
                    "SSH 登録が処理中に変更された")
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def identity(host):
    status = json_call(["tailscale", "status", "--json"])
    nodes = [n for n in status["Peer"].values()
             if n["HostName"] == host or n["DNSName"].split(".")[0] == host]
    require(len(nodes) == 1, host + " の登録に重複または欠落。管理画面で旧新ノードを確認")
    peer = nodes[0]
    ip = next((ip for ip in peer["TailscaleIPs"] if "." in ip), None)
    require(peer["HostName"] == host and peer["Online"] and ip and
            peer["DNSName"].split(".")[0] == host and peer["UserID"] == status["Self"]["UserID"],
            host + " の名前・オンライン状態・所有者を確認")
    node = json_call(["tailscale", "whois", "--json", ip])["Node"]
    require(node["StableID"] == peer["ID"] and node["Key"] == peer["PublicKey"] and
            node["Name"] == peer["DNSName"] and node["User"] == peer["UserID"] and
            any(item.split("/")[0] == ip for item in node["Addresses"]),
            host + " の識別情報が不一致")
    return ip, node, peer


def observed(host, typ):
    lines = call(["ssh-keyscan", "-T", "5", "-t", typ, host], timeout=15,
                 purpose="指定した機器の公開ホスト鍵取得").splitlines()
    keys = {" ".join(x.split()[1:3]) for x in lines if x and not x.startswith("#")}
    require(len(keys) == 1, "ホスト鍵が一意に決まらない")
    return keys.pop()


def verify_pi(expected_id=None, check=False):
    ip, node, peer = identity(PI)
    require(not expected_id or expected_id == node["StableID"], "LAN と OCI で Pi の ID が不一致")
    keys = {" ".join(x.split()[:2]) for x in node["Hostinfo"].get("sshHostKeys", [])}
    require(observed(ip, "ed25519") in keys, "Pi の公開鍵と Tailscale の登録が不一致")
    register(PI, keys, check)
    if not check and sys.stdin.isatty():
        run(MANAGE + ["true"], live=True, timeout=300, purpose="Tailscale SSH の本人認可")
    require(call(MANAGE + ["hostname"], timeout=60) == PI, "Pi の hostname が不一致")
    return peer


def verify_gate(check=False):
    ip, _, peer = identity(GATE)
    # tsnet の鍵は管理ノードの sshHostKeys とは別。既に検証した Pi 上で指紋だけを取得する。
    proof = call(MANAGE + ["sudo -n -u agent ssh-keygen -lf /var/lib/tailnet-gate/ssh/ssh_host_ecdsa_key"])
    key = observed(ip, "ecdsa")
    require(len(proof.split()) >= 2 and hmac.compare_digest(fingerprint(key), proof.split()[1]),
            "iwd-homectl の公開指紋が Pi のサービスと不一致")
    register(GATE, {key}, check)
    names = {line.split()[0] for line in call(APPLIANCES + ["help"]).splitlines() if line.strip()}
    require({"aircon", "lamp", "mainlight", "presence", "printer", "wake-mac"} <= names,
            "iwd-homectl のコマンドが不足")
    return peer
