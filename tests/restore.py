"""一時 HOME で実際の mise とローカル Git だけを使う。"""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest

ROOT = Path(__file__).resolve().parents[1]


class Restore(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve() / "new user"
        self.home.mkdir()
        self.repo = self.home / ".config/mise"
        self.env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin", "MISE_OFFLINE": "1",
                    "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"}

    def command(self, *args, ok=True):
        result = subprocess.run(args, cwd=self.home, env=self.env, stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode == 0, ok, (args, result.stdout, result.stderr))
        return result.stdout + result.stderr

    def adopt(self):
        self.mise = shutil.which("mise")
        self.assertIsNotNone(self.mise)
        src = self.home.parent / "origin"
        src.mkdir()
        for name in ("config.toml", "config.macos.toml", "config.oci.toml",
                     "mise.lock", "mise.macos.lock", "mise.oci.lock", ".gitignore",
                     "files/zshenv", "files/zshrc", "files/rsplug-gh", "config/fd/ignore"):
            (src / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, src / name)
        self.command("git", "init", "-q", src)
        self.command("git", "-C", src, "add", ".")
        self.command("git", "-C", src, "-c", "user.name=test", "-c", "user.email=test@example.invalid",
                     "commit", "-qm", "fixture")
        self.command(self.mise, "-E", "macos", "bootstrap", "--adopt", src.as_uri(),
                     "--only", "repos", "--save-env")
        profile = tomllib.loads((self.repo / "miserc.local.toml").read_text())
        self.assertEqual(profile["env"], ["macos"])
        configs = self.command(self.mise, "config", "ls", "--no-truncate")
        self.assertIn("config.macos.toml", configs)
        self.assertNotIn("config.oci.toml", configs)

    def test_dotfiles(self):
        self.adopt()
        targets = [self.home / ".zshenv", self.home / ".config/fd/ignore"]
        dot = (self.mise, "--no-hooks", "dot")
        self.command(*dot, "status", "--missing", *targets, ok=False)
        preview = self.command(*dot, "apply", "--dry-run", *targets)
        self.assertNotIn("automation/install.sh", preview)
        self.assertFalse(any(t.is_symlink() for t in targets))
        for _ in range(2):
            self.command(*dot, "apply", *targets)
            self.command(*dot, "status", "--missing", *targets)
            for target, source in zip(targets, ("files/zshenv", "config/fd/ignore")):
                self.assertTrue(target.is_symlink())
                self.assertTrue(target.samefile(self.repo / source))
        existing = self.home / ".zshrc"
        self.assertFalse(existing.is_symlink())
        existing.write_text("local")
        self.command(*dot, "apply", existing, ok=False)
        self.assertEqual(existing.read_text(), "local")
        self.assertFalse((self.home / ".local/share/mise/installs/go").exists())
        self.assertEqual(self.command("git", "-C", self.repo, "status", "--porcelain"), "")

    def test_xkit_data_home(self):
        default = self.home / ".local/share"
        custom = self.home / ".other data"
        for base in (default, custom):
            script = base / "muse-xkit/scripts/xkit.py"
            script.parent.mkdir(parents=True)
            script.write_text("import os, sys\n"
                              "assert os.environ['XKIT_SEARXNG_AUTOSTART'] == '0'\n"
                              "assert 'XKIT_SEARXNG_START_CMD' not in os.environ\n"
                              "assert sys.argv[1:] == ['two words']\n"
                              "print(__file__)\n")
        self.env["XKIT_SEARXNG_START_CMD"] = "unused"
        for value in (None, "", "relative", str(custom)):
            with self.subTest(value=value):
                if value is not None:
                    self.env["XDG_DATA_HOME"] = value
                base = custom if value == str(custom) else default
                result = self.command(ROOT / "files/xkit", "two words")
                self.assertEqual(result.strip(), str(base / "muse-xkit/scripts/xkit.py"))

    def test_ynotes_paths(self):
        oci = tomllib.loads((ROOT / "config.oci.toml").read_text())
        unit = oci["bootstrap"]["linux"]["systemd"]["units"]["juicefs-ynotes-ro"]
        home = "{{ env.HOME }}"
        mount = f"{home}/.local/share/ynotes/view"
        self.assertEqual(unit["environment_file"], [f"{home}/.config/ynotes/r2.env"])
        self.assertIn("--read-only", unit["exec_start"])
        self.assertIn(f"sqlite3://{home}/.local/state/ynotes/juice_ynotes-ro.db", unit["exec_start"])
        self.assertTrue(unit["exec_start"].endswith(" " + mount))
        self.assertTrue(unit["exec_stop"].endswith(" umount " + mount))
        secrets = json.loads((ROOT / "cloudflare/machine-secrets/secrets.json").read_text())
        key = secrets["secrets"]["oci_juicefs_ynotes_key"]
        self.assertEqual(key["path"], "~/.config/ynotes/juice_ynotes.key")

    def test_rsplug(self):
        self.adopt()
        # 外部プラグインの取得を避け、実行時の引数だけを検査する。
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        stub = bin_dir / "rsplug"
        stub.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/args"\n')
        stub.chmod(0o755)
        self.env["PATH"] = f"{bin_dir}:/usr/bin:/bin"
        self.command(self.mise, "run", "rsplug:generate")
        self.assertEqual((self.home / "args").read_text().splitlines(),
                         ["-i", str(self.repo / "config/nvim_rsplug/*.toml")])

    def test_inventory(self):
        report = self.command(sys.executable, "-ISB", ROOT / "restore/inventory.py")
        for key in ("macos+oci wrappers ssh requires tssh", "macos env RCLONE_PASSWORD_COMMAND",
                    "macos+oci tool_alias luafmt", "oci env GNCARDS_DATA", "macos dotfiles ~/.zshenv",
                    "macos+oci task rsplug:generate", "macos hook post-packages",
                    "macos+oci packages brew:nixfmt", "macos packages nix:comma",
                    "macos packages nix:bindfs", "macos packages nix:gocryptfs"):
            self.assertIn(key, report)
        self.assertEqual([line for line in report.splitlines() if line.endswith(" packages nix:nil")],
                         ["macos packages nix:nil"])
        for key in ("64", "65"):
            self.assertIn(f"defaults_entries com.apple.symbolichotkeys AppleSymbolicHotKeys {key} enabled", report)
        self.assertNotIn("find-generic-password", report)

    def test_manifest(self):
        tree = self.home / "private"
        tree.mkdir()
        path = tree / ".ignored"
        path.write_text("local")
        link = tree / "link"
        link.symlink_to("relative")
        args = (sys.executable, "-ISB", ROOT / "restore/manifest.py", tree)
        before = self.command(*args)
        self.assertEqual(self.command(*args), before)
        path.write_text("other")
        self.assertNotEqual(self.command(*args), before)
        path.write_text("local")
        path.chmod(0o700)
        self.assertNotEqual(self.command(*args), before)
        link.unlink()
        link.symlink_to("new")
        self.assertIn('"new"', self.command(*args))

    def test_readme(self):
        for path in (ROOT / "README.md", ROOT / "restore/macos.md"):
            for block in path.read_text().split("```sh")[1:]:
                commands = block.split("```")[0]
                self.command("/bin/sh", "-n", "-c", commands)
                if shutil.which("zsh"):
                    self.command(shutil.which("zsh"), "-fn", "-c", commands)


if __name__ == "__main__":
    unittest.main()
