"""Linux でも動く契約テスト。実機のインストーラは呼ばない。"""
import os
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
        self.repo = self.home / ".config/mise"
        self.repo.mkdir(parents=True)
        self.bin = self.home / "brew/bin"
        self.bin.mkdir(parents=True)
        self.env = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin"}
        self.profile = self.repo / "miserc.local.toml"
        for name in ("bootstrap", "restore/mac.py", "config.toml", "config.macos.toml",
                     "config.oci.toml", "mise.lock", "mise.macos.lock", "mise.oci.lock"):
            dest = self.repo / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text((ROOT / name).read_text().replace("/opt/homebrew/bin", str(self.bin))
                            if name in ("bootstrap", "restore/mac.py") else (ROOT / name).read_text())
        for name in ("files/zshenv", "files/zshrc", "config/fd/ignore"):
            dest = self.repo / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, dest)
        for name in ("freeze", "lazygit", "fish", "fish_functions", "fish_completions",
                     "kakehashi", "nvim", "amacskk", "audiorouter", "ghostty"):
            shutil.copytree(ROOT / "config" / name, self.repo / "config" / name, symlinks=True)
        self.command("git", "init", "-q")
        self.command("git", "add", "config")
        self.stub("uname", 'case "$1" in -m) echo arm64;; *) echo Darwin;; esac')
        self.stub("fish", "exit 99")
        self.stub("mise", '''echo "$*" >> "$HOME/calls"
case "$1" in
    install) [ "$2" != --dry-run ] || exit 0
             [ "$2" = --locked ] && touch "$HOME/installed";;
    where) [ -f "$HOME/installed" ] || exit 1
           cat "$HOME/versions/$2";;
    *) exit 99;;
esac''')
        for name, rows in tomllib.loads((ROOT / "mise.lock").read_text())["tools"].items():
            out = self.home / "versions" / name
            out.parent.mkdir(parents=True, exist_ok=True)
            prefix = self.home / "installs" / name / rows[0]["version"]
            out.write_text(str(prefix))
            if name == "python":
                (prefix / "bin").mkdir(parents=True)
                (prefix / "bin/python3").symlink_to(sys.executable)

    def stub(self, name, body):
        path = self.bin / name
        path.write_text("#!/bin/sh\n" + body + "\n")
        path.chmod(0o755)

    def command(self, *args, ok=True):
        r = subprocess.run(args, env=self.env, cwd=self.repo, capture_output=True, text=True)
        self.assertEqual(r.returncode == 0, ok, (args, r.stdout, r.stderr))
        return r.stdout

    def boot(self, *args, ok=True):
        return self.command("/bin/sh", "bootstrap", *args, ok=ok)

    def seed(self):
        self.boot("apply", "profile")
        self.boot("apply", "python")

    @unittest.skipUnless(shutil.which("mise"), "mise required")
    def test_real_mise_offline(self):
        # 実バイナリの設定解決と dry-run のみ。実ホストの HOME と環境変数は渡さない。
        import json
        self.env["MISE_OFFLINE"] = "1"
        mise = shutil.which("mise")
        self.boot("apply", "profile")
        (self.bin / "mise").unlink()
        (self.bin / "mise").symlink_to(mise)
        self.boot("plan", "python")
        # 仮のインストール先で where を解決させる。ネットワーク取得はしない。
        python = Path((self.home / "versions/python").read_text())
        fake = self.home / ".local/share/mise/installs/python" / python.name
        fake.mkdir(parents=True)
        (fake / "bin").symlink_to(python / "bin")
        self.boot("check", "python")
        self.boot("plan", "tools")
        self.boot("apply", "base")
        self.boot("check", "base")
        for profile in ("macos", "oci"):
            self.profile.write_text(f'env = ["{profile}"]\n')
            configs = json.loads(self.command(mise, "config", "ls", "--json"))
            self.assertEqual({Path(c["path"]).name for c in configs},
                             {"config.toml", f"config.{profile}.toml"})
        self.boot("apply", "profile", ok=False)

    def test_profile(self):
        self.boot()
        self.boot("check", ok=False)
        self.boot("apply", "all", ok=False)
        self.assertFalse(self.profile.exists())
        self.profile.symlink_to("missing")
        self.boot("apply", ok=False)
        self.profile.unlink()
        self.profile.write_text('env = ["oci"]\n')
        self.boot("apply", ok=False)
        self.assertEqual(self.profile.read_text(), 'env = ["oci"]\n')
        self.assertFalse((self.home / "calls").exists())

    def test_native_entry(self):
        # prefix も含めて未変更の入口を通す。uname だけを置き換える。
        shutil.copy2(ROOT / "bootstrap", self.repo / "bootstrap")
        self.command("./bootstrap")
        self.command("./bootstrap", "apply", "profile")
        self.command("./bootstrap", "check", "profile")
        self.assertEqual(self.profile.read_text(), 'env = ["macos"]\n')
        self.assertFalse((self.home / "calls").exists())

    def test_conflict_and_failure(self):
        self.seed()
        (self.home / ".zshrc").write_text("keep")
        self.boot("apply", "base", ok=False)
        self.assertFalse((self.home / ".zshenv").is_symlink())
        self.assertEqual((self.home / ".zshrc").read_text(), "keep")
        (self.repo / "config.local.toml").touch()
        self.boot("apply", "tools", ok=False)
        self.assertNotIn(" fd ", (self.home / "calls").read_text())
        (self.repo / "config.local.toml").unlink()
        self.stub("mise", "exit 42")
        self.boot("apply", "python", ok=False)
        self.boot("plan", "python", ok=False)

    @unittest.skipUnless(shutil.which("fish"), "fish required")
    def test_linux_dot(self):
        self.stub("uname", "echo Linux")
        self.stub("mise", 'echo "$*" > "$HOME/calls"')
        (self.repo / "flake.nix").touch()
        self.command(shutil.which("fish"), "--no-config", "-c",
                     "source config/fish_functions/dot.fish; dot")
        self.assertEqual((self.home / "calls").read_text(), "bootstrap\n")
        self.command(shutil.which("fish"), "--no-config", "-c",
                     "source config/fish_functions/dot.fish; "
                     "source config/fish_functions/dot-sh.fish; dot sh echo hi")
        self.assertEqual((self.home / "calls").read_text(), "exec -- echo hi\n")
        self.assertFalse(self.profile.exists())

    def test_guard(self):
        self.stub("uname", "echo Linux")
        self.boot("apply", ok=False)
        self.assertFalse(self.profile.exists())

    def test_restart(self):
        self.boot("apply", "profile")
        self.boot("plan", "python")
        self.boot("check", "python", ok=False)
        self.assertFalse((self.home / "installed").exists())
        self.seed()
        self.boot("plan", "base")
        self.boot("check", "base", ok=False)
        first = self.home / ".zshenv"
        self.assertFalse(first.is_symlink())
        conflict = self.home / ".config/lazygit"
        conflict.mkdir()
        self.boot("apply", "base", ok=False)
        self.assertFalse(first.is_symlink())
        conflict.rmdir()
        conflict.symlink_to("dangling")
        self.boot("apply", "base", ok=False)
        self.assertEqual(conflict.readlink(), Path("dangling"))
        conflict.unlink()
        self.boot("apply", "base")
        first.unlink()
        self.boot("apply", "base")
        self.boot("check", "base")
        self.assertEqual(first.readlink(), self.repo / "files/zshenv")
        self.assertFalse((self.home / ".config/git").exists())

    def test_parent(self):
        self.seed()
        (self.home / ".config/fd").symlink_to(self.home)
        self.boot("apply", "base", ok=False)
        self.assertFalse((self.home / "ignore").exists())

    def test_features(self):
        self.seed()
        self.boot("plan", "tools")
        self.boot("apply", "tools")
        self.boot("check", "tools")
        self.assertNotIn("file-view", (self.home / "calls").read_text())
        self.boot("apply", "editor", ok=False)
        (self.home / ".cache/rsplug").mkdir(parents=True)
        (self.home / ".cache/rsplug/init.lua").touch()
        (self.repo / "config/fish_functions/unmanaged.fish").touch()
        for phase in ("fish", "editor", "desktop"):
            self.boot("apply", phase)
            self.boot("check", phase)
        self.assertFalse((self.home / ".config/fish/functions/unmanaged.fish").exists())
        self.assertFalse((self.home / "Library").exists())
        self.assertFalse((self.home / ".config/fish/completions").is_symlink())
        self.assertTrue((self.home / ".config/fish/completions/dot.fish").is_symlink())
        fish = shutil.which("fish")
        if fish:
            self.command(fish, "--no-config", "-c",
                         'source ~/.config/fish/functions/dot.fish; dot check profile')
            self.command(fish, "--no-config", "-c",
                         'source ~/.config/fish/functions/dot.fish; dot -a', ok=False)


if __name__ == "__main__":
    unittest.main()
