"""一切の実機・ネットワーク・秘密を必要としない復旧の回帰テスト。"""

import base64
from contextlib import ExitStack, redirect_stdout
import hmac
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
from subprocess import CompletedProcess
import sys
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pi/recovery"))
import bootstrap
import hosts
import media
import pi_target as pi
import recover

A = "02:00:00:00:00:01"
B = "02:00:00:00:00:02"
C = "02:00:00:00:00:03"
CONFIG = json.dumps({"hue": {"lights": {"lamp": A, "other": C}}, "x": 2}).encode()


def key(n):
    name = b"ssh-ed25519"
    blob = len(name).to_bytes(4, "big") + name + b"\x00\x00\x00\x20" + bytes([n]) * 32
    return name.decode() + " " + base64.b64encode(blob).decode()


def archive(path="homekit/sub/state", kind=tarfile.REGTYPE):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        info = tarfile.TarInfo(path)
        info.type = kind
        info.size = 1
        tar.addfile(info, io.BytesIO(b"x"))
    return buf.getvalue()


class Safety(unittest.TestCase):
    def test_ssh_hash_and_shared_alias(self):
        salt = b"salt"
        digest = hmac.digest(salt, hosts.PI.encode(), "sha1")
        hashed = "|1|" + base64.b64encode(salt).decode() + "|" + base64.b64encode(digest).decode()
        old = f"# header\n{hashed} {key(1)}\n{hosts.PI},other {key(1)} note\n"
        with self.assertRaises(pi.Stop):
            hosts.new_hosts(old, hosts.PI, {key(2)}, verify_only=True)
        new = hosts.new_hosts(old, hosts.PI, {key(2)})
        self.assertEqual(new, f"# header\nother {key(1)} note\n{hosts.PI} {key(2)}\n")
        self.assertEqual(hosts.new_hosts(new, hosts.PI, {key(2)}, verify_only=True), new)
        with self.assertRaises(pi.Stop):
            hosts.new_hosts("@revoked " + old.splitlines()[2], hosts.PI, {key(2)})

    def test_untrusted_or_ambiguous_node_does_not_register(self):
        node = {"StableID": "pi-1", "Hostinfo": {"sshHostKeys": [key(1)]}}
        with patch.object(hosts, "identity", return_value=("192.0.2.4", node, {})), \
             patch.object(hosts, "observed", return_value=key(2)), \
             patch.object(hosts, "register") as save, \
             patch.object(hosts, "call", return_value="256 " + hosts.fingerprint(key(1))):
            with self.assertRaises(pi.Stop):
                hosts.verify_pi("pi-2")
            with self.assertRaises(pi.Stop):
                hosts.verify_pi("pi-1")
            with self.assertRaises(pi.Stop):
                hosts.verify_gate()
            save.assert_not_called()
        peers = {x: {"HostName": hosts.GATE} for x in "ab"}
        with patch.object(hosts, "json_call", return_value={"Peer": peers}), self.assertRaises(pi.Stop):
            hosts.identity(hosts.GATE)

    def test_media_not_internal_or_virtual_or_partition(self):
        disk = {"DeviceNode": "/dev/disk9", "DeviceIdentifier": "disk9", "Internal": False,
                "RemovableMedia": True, "Writable": True, "VirtualOrPhysical": "Physical", "Whole": True,
                "BusProtocol": "USB", "MediaName": "SD Card", "TotalSize": 7910457344,
                "IORegistryEntryName": "SD reader", "DeviceTreePath": "slot"}
        listing = {"AllDisksAndPartitions": [{"DeviceIdentifier": "disk9", "Partitions": []}]}
        instance = {"BSD Name": "disk9", "Whole": True, "Removable": True, "Writable": True,
                    "Size": disk["TotalSize"], "IORegistryEntryID": 4711}
        def info(cls, *_):
            if cls[0] == "ioreg":
                return plistlib.dumps([instance])
            return plistlib.dumps(disk if cls[1] == "info" else listing)
        with patch.object(media, "run", side_effect=info):
            original = media.disk_info("/dev/disk9")
            self.assertEqual(original[2], disk["TotalSize"])
            with patch.dict(instance, {"IORegistryEntryID": 4712}):
                self.assertNotEqual(media.disk_info("/dev/disk9"), original)
            with patch.dict(instance, {"IORegistryEntryID": 0}), self.assertRaises(pi.Stop):
                media.disk_info("/dev/disk9")
            del disk["Whole"]
            with self.assertRaises(pi.Stop):
                media.disk_info("/dev/disk9")
            disk["Whole"] = True
            for name in ("/dev/disk0", "/dev/disk9s1", "/dev/rdisk9", "/dev/disk1"):
                with self.assertRaises(pi.Stop):
                    media.disk_info(name)
            for field, value in (("Internal", True), ("Writable", False), ("Whole", False),
                                 ("RemovableMedia", False), ("VirtualOrPhysical", "Virtual")):
                with patch.dict(disk, {field: value}), self.assertRaises(pi.Stop):
                    media.disk_info("/dev/disk9")
            listing["AllDisksAndPartitions"][0]["Partitions"].append({"Content": "Apple_APFS"})
            with self.assertRaises(pi.Stop):
                media.disk_info("/dev/disk9")

    def test_backup_failure_blocks_flash(self):
        with TemporaryDirectory() as folder, ExitStack() as stack:
            root = Path(folder).resolve()
            (root / ".ssh").mkdir()
            (root / ".ssh/id_ecdsa_sk.pub").write_text(key(2))
            stack.enter_context(patch.object(media, "WORK", root))
            stack.enter_context(patch.object(media, "HOME", root))
            stack.enter_context(patch.object(media.sys, "platform", "darwin"))
            for stream in (sys.stdin, sys.stdout):
                stack.enter_context(patch.object(stream, "isatty", return_value=True))
            for fn, value in (("disk_info", ("disk", "SD", 8000000000)), ("imager", "imager"),
                              ("official_image", "image"), ("confirm", None), ("report", None)):
                stack.enter_context(patch.object(media, fn, return_value=value))
            stack.enter_context(patch("builtins.input", side_effect=["1", "ssid"]))
            stack.enter_context(patch.object(media.getpass, "getpass", return_value="fixture_only"))
            stack.enter_context(patch.object(media, "backup", side_effect=pi.Stop("mismatch")))
            run = stack.enter_context(patch.object(media, "run"))
            with self.assertRaisesRegex(pi.Stop, "mismatch"):
                media.prepare("/dev/disk9")
            self.assertEqual([c.args[0][0] for c in run.call_args_list], ["ssh-keygen", "/usr/bin/sudo"])

    def test_copy_must_still_exist_while_writing(self):
        with TemporaryDirectory() as tmp:
            image = Path(tmp) / "original.cdr"
            checksum = Path(tmp) / "original.cdr.sha256"
            image.write_bytes(b"abcd")
            digest = hashlib.sha256(image.read_bytes()).hexdigest()
            checksum.write_text(f"{digest}  original.cdr\n")
            saved = media.Copy(image, digest, media.fingerprint_file(image), media.fingerprint_file(checksum))
            with saved.guard(4):
                saved.verify_paths()
                image.rename(image.with_suffix(".moved"))
                image.write_bytes(b"abcd")
                with self.assertRaises(pi.Stop):
                    saved.verify_paths()
            with self.assertRaises(pi.Stop), saved.guard(4):
                pass
            checksum.write_text("bad")
            altered = media.Copy(image, digest, media.fingerprint_file(image), media.fingerprint_file(checksum))
            with self.assertRaises(pi.Stop), altered.guard(4):
                pass

    def test_resume_requires_same_sd_and_positive_halt_confirmation(self):
        with TemporaryDirectory() as tmp, patch.object(media, "WORK", Path(tmp).resolve()), \
             patch.object(media, "report"), patch.object(media, "register") as save:
            ticket = "wakepi-" + "0" * 24 + ".txt"
            token = media.remember_ticket(ticket, ("disk", "SD", 8000000000), "fixture",
                                          "wakepi-original-20261216-124716.cdr")
            media.mark_verified(token)
            with patch.object(media.select, "select", return_value=([], [], [])), self.assertRaises(pi.Stop):
                media.receive_key()
            self.assertEqual(json.loads((media.WORK / "pending-key.json").read_bytes())["file"], ticket)
            save.assert_not_called()

    def test_unverified_sd_does_not_prompt_to_boot_or_register(self):
        with TemporaryDirectory() as tmp, patch.object(media, "WORK", Path(tmp).resolve()), \
             patch.object(media, "VOLUMES", Path(tmp).resolve()), patch.object(media, "report") as report, \
             patch.object(media, "register") as save, patch.object(media, "confirm") as confirm:
            folder = media.WORK / "bootfs"
            folder.mkdir()
            (folder / "user-data").write_text("same")
            disk = ("disk", "SD", 8000000000)
            original = "wakepi-original-20261216-124716.cdr"
            ticket = "wakepi-" + "0" * 24 + ".txt"
            token = media.remember_ticket(ticket, disk, "same", original)
            with self.assertRaisesRegex(pi.Stop, "検証済みとは扱わない"):
                media.receive_key()
            report.assert_any_call("今回の初期設定と一致する bootfs: 1 件")
            confirm.assert_not_called()
            save.assert_not_called()
            self.assertEqual(media.interrupted_write(retry=True), token)
            confirm.assert_called_once()
            retry = media.remember_ticket(None, disk, "new", original, token)
            with self.assertRaises(pi.Stop):
                media.mark_verified(token)
            media.mark_verified(retry)
            self.assertFalse((media.WORK / "pending-write.json").exists())
            media.receive_key()
            self.assertEqual(confirm.call_args.args[1], "接続済")
            self.assertFalse((media.WORK / "pending-key.json").exists())

    def test_interruption_inside_imager_is_durable(self):
        with TemporaryDirectory() as folder, ExitStack() as stack:
            root = Path(folder).resolve()
            (root / ".ssh").mkdir()
            (root / ".ssh/id_ecdsa_sk.pub").write_text(key(2))
            stack.enter_context(patch.object(media, "WORK", root))
            stack.enter_context(patch.object(media, "HOME", root))
            stack.enter_context(patch.object(media, "VOLUMES", root))
            stack.enter_context(patch.object(media.sys, "platform", "darwin"))
            for stream in (sys.stdin, sys.stdout):
                stack.enter_context(patch.object(stream, "isatty", return_value=True))
            for fn, value in (("disk_info", ("disk", "SD", 8000000000)), ("imager", "imager"),
                              ("official_image", "image"), ("confirm", None), ("report", None),
                              ("verify_image", None), ("verify_source", None)):
                stack.enter_context(patch.object(media, fn, return_value=value))
            stack.enter_context(patch("builtins.input", side_effect=["2", "ssid"]))
            stack.enter_context(patch.object(media.getpass, "getpass", return_value="fixture_only"))
            backup = stack.enter_context(patch.object(media, "backup"))
            backup.return_value.image = root / "wakepi-original-20261216-124716.cdr"
            def command(cmd, **kwargs):
                if cmd[0] == "imager":
                    data = (root / "pending-write.json").read_text()
                    self.assertNotIn("fixture_only", data)
                    self.assertIn(json.loads(data)["file"], Path(cmd[cmd.index("--cloudinit-userdata") + 1]).read_text())
                    raise KeyboardInterrupt
            stack.enter_context(patch.object(media, "run", side_effect=command))
            with self.assertRaises(KeyboardInterrupt):
                media.prepare("/dev/disk9")
            self.assertFalse((root / "pending-key.json").exists())
            with self.assertRaisesRegex(pi.Stop, "検証済みとは扱わない"):
                media.receive_key()

    def test_cloud_config_not_plaintext(self):
        user, network = media.cloud_files(key(3), "2.4GHz", "fixture_only")
        self.assertNotIn("fixture_only", user + network)
        self.assertIn(["systemctl", "enable", "--now", "ssh"], json.loads(user.split("\n", 1)[1])["runcmd"])
        self.assertFalse(json.loads(user.split("\n", 1)[1])["ssh_pwauth"])
        self.assertIn(key(3), user)
        with self.assertRaises(pi.Stop):
            media.cloud_files(key(3), "2.4GHz", "short")

    def test_public_host_key_relay_and_offline_preflight(self):
        ticket = "wakepi-" + "0" * 24 + ".txt"
        user, _ = media.cloud_files(key(2), "ssid", "fixture_only", ticket)
        config = json.loads(user.split("\n", 1)[1])
        self.assertEqual(config["power_state"]["mode"], "poweroff")
        self.assertIn("/boot/firmware/" + ticket, config["power_state"]["condition"])
        self.assertIn("ssh_host_ed25519_key.pub", str(config["runcmd"]))
        self.assertNotIn("private", user)
        with patch.object(recover, "run"), patch.object(recover, "report"), \
             patch.object(recover, "backup_data", side_effect=[CONFIG, archive()]), \
             patch.object(pi, "restore_homekit") as extract:
            recover.preflight()
            extract.assert_not_called()
        with patch.object(recover, "run"), \
             patch.object(recover, "backup_data", side_effect=[CONFIG, archive("../bad")]), \
             self.assertRaises(pi.Stop):
            recover.preflight()

    def test_status_and_whois_must_match(self):
        peer = dict(HostName=hosts.PI, DNSName=hosts.PI + ".test.", ID="node1",
                    TailscaleIPs=["192.0.2.4"], UserID=71, Online=True, PublicKey="nodekey:fake")
        status = {"Peer": {"nodekey:fake": peer}, "Self": {"UserID": 71}}
        node = dict(StableID="node1", Key="nodekey:fake", Name=hosts.PI + ".test.",
                    User=71, Addresses=["192.0.2.4/32"])
        with patch.object(hosts, "json_call", side_effect=[status, {"Node": node}]):
            self.assertEqual(hosts.identity(hosts.PI)[0], "192.0.2.4")
        for change in ({"StableID": "node2"}, {"User": 72}, {"Name": "different.test."},
                       {"Key": "nodekey:changed"}, {"Addresses": ["192.0.2.5/32"]}):
            with patch.object(hosts, "json_call", side_effect=[status, {"Node": node | change}]), \
                 self.assertRaises(pi.Stop):
                hosts.identity(hosts.PI)

    def test_homekit_existing_state_never_replaced(self):
        with TemporaryDirectory() as tmp, patch.object(pi, "STATE", Path(tmp).resolve() / "homekit"):
            for path, kind in (("../outside", tarfile.REGTYPE), ("homekit/../../outside", tarfile.REGTYPE),
                               ("homekit", tarfile.REGTYPE), ("homekit/key", tarfile.SYMTYPE)):
                with self.assertRaises(pi.Stop):
                    pi.restore("homekit", archive(path, kind))
            self.assertFalse(pi.STATE.exists())
            pi.restore("homekit", archive())
            with self.assertRaises(pi.Stop):
                pi.restore("homekit", archive("homekit/another"))
            self.assertEqual((pi.STATE / "sub/state").read_bytes(), b"x")

    def test_address_compare_and_swap(self):
        with TemporaryDirectory() as tmp, patch.object(pi, "CONFIG", Path(tmp).resolve() / "config"):
            pi.restore("config", CONFIG)
            with self.assertRaises(FileExistsError):
                pi.restore("config", CONFIG)
            with self.assertRaises(pi.Stop):
                pi.update_lamp(C, B)
            self.assertEqual(pi.CONFIG.read_bytes(), CONFIG)
            pi.update_lamp(A, B)
            changed = json.loads(pi.CONFIG.read_bytes())
            self.assertEqual(changed, {"hue": {"lights": {"lamp": B, "other": C}}, "x": 2})
            self.assertEqual(pi.CONFIG.stat().st_mode & 0o777, 0o600)

    def test_bluez_skips_existing_safe_bond(self):
        result = CompletedProcess([], 0, "  Paired: yes\n  Bonded: yes\n")
        with patch.object(pi.subprocess, "run", return_value=result), patch.object(pi.os, "openpty") as pty:
            pi.pair(A)
            result.stdout = "Paired: yes\nBonded: no"
            with self.assertRaises(pi.Stop):
                pi.pair(A)
            pty.assert_not_called()

    def test_lamp_zero_many_unchanged_and_only_changed_candidate(self):
        with patch.object(recover, "confirm") as confirm:
            for devices in ([], [{"address": B}, {"address": C}], [{"address": "bad"}]):
                with self.assertRaises(pi.Stop):
                    recover.select_lamp(A, devices)
            self.assertEqual(recover.select_lamp(A, [{"address": A}, {"address": C}]), A)
            confirm.assert_not_called()
            self.assertEqual(recover.select_lamp(A, [{"address": B}]), B)
            confirm.assert_called_once()

    def test_policy_proof_distinguishes_exit_and_gate(self):
        self.assertEqual(recover.policy_pending({"ExitNodeOption": True}, {}), [])
        self.assertEqual(len(recover.policy_pending({"ExitNodeOption": False},
                                                   {"KeyExpiry": "2030-01-01T00:00:00Z"})), 2)
        self.assertEqual(recover.policy_pending({"ExitNodeOption": True}, {"KeyExpiry": "0001-01-01T00:00:00Z"}), [])

    def test_kernel_does_not_reboot_healthy_board(self):
        with patch.object(bootstrap, "call", return_value="abc\ninstalled\noverlay\nrunning"), \
             patch.object(bootstrap, "run") as run:
            bootstrap.install_kernel(None)
            run.assert_not_called()

    def test_dry_run_never_connects(self):
        with patch.object(recover.subprocess, "run") as cmd, redirect_stdout(io.StringIO()):
            recover.main(["--dry-run"])
            cmd.assert_not_called()

    def test_duplicate_recovery_and_injection_blocked(self):
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"XDG_STATE_HOME": tmp}):
            with recover.lock(), self.assertRaises(pi.Stop), recover.lock():
                pass
        with patch.object(recover.subprocess, "run") as run, self.assertRaises(pi.Stop):
            recover.remote_post(False, "abc;true")
        run.assert_not_called()


class Scenario(unittest.TestCase):
    def setUp(self):
        self.state = {"config": False, "homekit": True}
        self.addr = A
        self.bond = None
        self.operations = []
        self.bridge = "start"
        self.pair_error = False
        stack = ExitStack()
        self.addCleanup(stack.close)
        for name in ("verify_pi", "verify_gate", "confirm", "report"):
            stack.enter_context(patch.object(recover, name))
        recover.verify_pi.return_value = {"ExitNodeOption": True}
        recover.verify_gate.return_value = {}
        stack.enter_context(patch.object(recover, "target", side_effect=self.target))
        stack.enter_context(patch.object(recover, "run", side_effect=self.run_cmd))
        stack.enter_context(patch.object(recover, "json_call", side_effect=self.query))
        stack.enter_context(patch.object(recover.time, "sleep"))

    def target(self, action, *args, **kwargs):
        if action == "state":
            return json.dumps(self.state)
        if action == "address":
            return self.addr
        if action == "bond":
            return "yes" if args[0] == self.bond else "no"
        if action == "bridge":
            return self.bridge
        if action == "usb":
            return ""
        self.operations.append(action)
        if action == "restore":
            self.assertEqual(kwargs["data"], CONFIG)
            self.state[args[0]] = True
        elif action == "pair":
            if self.pair_error:
                raise pi.Stop("timeout")
            self.bond = args[0]
        elif action == "change":
            self.assertEqual(args, (self.addr, self.bond))
            self.addr = args[1]
            self.bridge = "restart"
        else:
            self.fail(action)

    def run_cmd(self, cmd, **kwargs):
        if cmd[0] == "sh":
            self.assertEqual(cmd[-1], "pi_homectl_config")
            return CONFIG
        if cmd[-1] == recover.HEALTH:
            return b""
        self.assertIn("systemctl", cmd[-1])
        self.operations.append("homekit")
        self.bridge = "ok"

    def query(self, cmd, **kwargs):
        if cmd[-1] == "lamp discover":
            return [{"address": B}]
        self.assertEqual(cmd[-1], "lamp status lamp")
        return {"name": "lamp", "address": self.addr, "power": "off"}

    def test_retry_and_read_only_after_interrupted_pair(self):
        with self.assertRaises(pi.Stop):
            recover.post(check=True)
        self.assertEqual(self.operations, [])
        self.pair_error = True
        with self.assertRaisesRegex(pi.Stop, "timeout"):
            recover.post(check=False)
        self.assertEqual(self.operations, ["restore", "pair"])
        self.assertEqual(self.addr, A)
        self.operations.clear()
        self.pair_error = False
        recover.post(check=False)
        self.assertEqual(self.operations, ["pair", "change", "homekit"])
        self.operations.clear()
        recover.post(check=False)
        recover.post(check=True)
        self.assertEqual(self.operations, [])

    def test_old_bond_is_not_proof_of_current_address(self):
        self.state["config"] = True
        self.bond = A
        self.bridge = "ok"
        with patch.object(recover, "json_call", side_effect=[
            pi.Stop("old lamp"), [{"address": B}], {"name": "lamp", "address": B, "power": "off"}
        ]):
            recover.post(check=False)
        self.assertEqual(self.operations, ["pair", "change", "homekit"])
        self.assertEqual(self.addr, B)

    def test_service_restart_pending_survives_interruption(self):
        self.state["config"] = True
        self.bond = self.addr
        self.bridge = "restart"
        with self.assertRaises(pi.Stop):
            recover.post(check=True)
        self.assertEqual(self.operations, [])
        recover.post(check=False)
        self.assertEqual(self.operations, ["homekit"])


if __name__ == "__main__":
    unittest.main()
