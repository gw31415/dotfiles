"""rex-dopa-monitor.py のプロセスの分け方と、Claude Code の記録の読み方のテスト。

python3 files/rex_dopa_monitor_test.py (Mac でなくても走る)。
"""

import importlib.util
import json
import os
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "rdm", os.path.join(os.path.dirname(os.path.abspath(__file__)), "rex-dopa-monitor.py")
)
rdm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rdm)

REX = "/Users/x/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex server run --listen unix:///x"
ME = 501


def row(pid, ppid, name, args=None, tty="??", pgid=None, uid=ME):
    return (pid, ppid, pgid if pgid is not None else pid, uid, tty, name, args if args is not None else name)


BASE = [
    row(1, 0, "launchd", uid=0),
    row(10, 1, "rex", REX),
    row(11, 1, "Claude", "/Applications/Claude.app/Contents/MacOS/Claude"),
    row(12, 1, "chrome_crashpad_handler", pgid=9),  # Electron の常駐。長 9 はもういない
]


class WorkTest(unittest.TestCase):
    def work(self, extra):
        return rdm.work_processes(BASE + extra, ME)

    def test_idle(self):
        self.assertEqual(self.work([row(20, 10, "fish", "-fish", tty="ttys001")]), {})

    def test_login_wrapper(self):
        login = row(19, 10, "login", "login -fp x /opt/homebrew/bin/fish", tty="ttys001")
        self.assertEqual(self.work([login, row(20, 19, "fish", "-fish", tty="ttys001")]), {})
        w = self.work([login, row(20, 19, "fish", "-fish", tty="ttys001"), row(21, 20, "sleep", "sleep 9", tty="ttys001")])
        self.assertEqual(set(w), {21})

    def test_foreground_command(self):
        w = self.work([row(20, 10, "fish", "-fish", tty="ttys001"), row(21, 20, "make", tty="ttys001", pgid=21)])
        self.assertEqual(set(w), {21})

    def test_child_of_work_is_work(self):
        w = self.work([
            row(20, 10, "fish", "-fish", tty="ttys001"),
            row(21, 20, "make", tty="ttys001", pgid=21),
            row(22, 21, "nvim", tty="ttys001", pgid=21),
        ])
        self.assertEqual(set(w), {21, 22})

    def test_editor_idle_and_its_lsp(self):
        w = self.work([
            row(20, 10, "fish", "-fish", tty="ttys001"),
            row(21, 20, "nvim", tty="ttys001", pgid=21),
            row(22, 21, "lua-language-server", pgid=22),
        ])
        self.assertEqual(w, {})

    def test_editor_make_and_terminal(self):
        w = self.work([
            row(20, 10, "fish", "-fish", tty="ttys001"),
            row(21, 20, "nvim", tty="ttys001", pgid=21),
            row(22, 21, "fish", "fish -c make", pgid=22),
            row(23, 22, "make", pgid=22),
            row(24, 21, "fish", "fish", tty="ttys002"),
            row(25, 24, "cargo", "cargo build", tty="ttys002"),
        ])
        self.assertEqual(set(w), {22, 23, 25})

    def test_rex_server_named_in_args(self):
        # Rex サーバーのパスを文字列に含むだけのプロセスはサーバーでない
        fake = row(60, 1, "python3", "python3 - x /Rex Server.app/Contents/MacOS/rex server run y")
        self.assertEqual(self.work([fake, row(61, 60, "make", tty="ttys009")]), {})

    def test_relay_script(self):
        w = self.work([row(20, 10, "sh", "sh -c p=$$; ...", tty="ttys001")])
        self.assertEqual(set(w), {20})

    def test_detached_on_tty(self):
        # nohup で残り、親が終わって launchd に引き取られた (長 21 はいる)。tty で拾う
        w = self.work([row(20, 10, "fish", "-fish", tty="ttys001"), row(30, 1, "python3", "python3 job.py", tty="ttys001", pgid=20)])
        self.assertEqual(set(w), {30})

    def test_orphan_job_anywhere(self):
        w = self.work([row(30, 1, "sleep", "sleep 600", pgid=29)])
        self.assertEqual(set(w), {30})

    def test_daemon_is_not_orphan(self):
        self.assertEqual(self.work([row(30, 1, "Finder")]), {})

    def test_other_users_orphan(self):
        self.assertEqual(self.work([row(30, 1, "x", pgid=29, uid=0)]), {})

    def test_claude_desktop(self):
        cc = "/Users/x/Library/Application Support/Claude/claude-code/2.1.337/h/claude.app/Contents/MacOS/claude"
        snap = "/bin/zsh -c source /Users/x/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'sleep 20'"
        w = self.work([
            row(40, 11, "claude", cc),
            row(41, 40, "node", "node mcp-server.js"),
            row(42, 41, "sh", "sh -c helper"),
            row(43, 40, "zsh", snap, pgid=43),
            row(44, 43, "sleep", "sleep 20", pgid=43),
        ])
        self.assertEqual(set(w), {43, 44})

    def test_claude_in_rex(self):
        snap = "/run/current-system/sw/bin/zsh -c source /Users/x/.claude/shell-snapshots/s.sh && eval 'x'"
        w = self.work([
            row(20, 10, "fish", "-fish", tty="ttys001"),
            row(21, 20, "claude", "claude", tty="ttys001", pgid=21),
            row(22, 21, "sh", "sh -c npx some-mcp", pgid=21, tty="ttys001"),
            row(23, 21, "zsh", snap, pgid=23),
        ])
        self.assertEqual(set(w), {23})

    def test_cowork_vm(self):
        w = self.work([row(50, 1, "com.apple.Virtualization.VirtualMachine", "/System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine")])
        self.assertEqual(set(w), {50})

    def test_command_mode(self):
        self.assertFalse(rdm.command_mode("-fish"))
        self.assertFalse(rdm.command_mode("zsh -l -i"))
        self.assertTrue(rdm.command_mode("zsh -lc make"))
        self.assertTrue(rdm.command_mode("bash script.sh"))
        self.assertTrue(rdm.command_mode("fish --command ls"))


class StaleTest(unittest.TestCase):
    S = rdm.STALE_SECONDS

    def test_stuck_orphan_dropped_once(self):
        # 2026-12-10: 固まった nvim の出力を待つ tail が親の終わったジョブとして残り、dopa を 12 時間持った
        track = {}
        procs = {10: "orphan:tail"}
        kept, new = rdm.drop_stale(procs, {10: "0:00.00"}, track, 0)
        self.assertEqual(kept, procs)
        kept, new = rdm.drop_stale(procs, {10: "0:00.00"}, track, self.S - 1)
        self.assertEqual(kept, procs)
        kept, new = rdm.drop_stale(procs, {10: "0:00.00"}, track, self.S)
        self.assertEqual((kept, new), ({}, {10: "orphan:tail"}))
        kept, new = rdm.drop_stale(procs, {10: "0:00.00"}, track, self.S + 2)
        self.assertEqual((kept, new), ({}, {}))  # 記録は一度だけ

    def test_busy_job_kept(self):
        track = {}
        for t in range(0, self.S * 2, 60):
            kept, _ = rdm.drop_stale({10: "orphan:make"}, {10: f"0:{t:05d}"}, track, t)
        self.assertEqual(kept, {10: "orphan:make"})

    def test_resumes_when_cpu_moves(self):
        track = {}
        rdm.drop_stale({10: "claude:bash"}, {10: "0:01.00"}, track, 0)
        kept, _ = rdm.drop_stale({10: "claude:bash"}, {10: "0:01.00"}, track, self.S)
        self.assertEqual(kept, {})
        kept, _ = rdm.drop_stale({10: "claude:bash"}, {10: "0:01.05"}, track, self.S + 2)
        self.assertEqual(kept, {10: "claude:bash"})

    def test_rex_and_vm_never_stale(self):
        track = {}
        procs = {10: "rex:sleep", 11: "cowork-vm"}
        rdm.drop_stale(procs, {10: "0:00.00", 11: "0:00.00"}, track, 0)
        kept, _ = rdm.drop_stale(procs, {10: "0:00.00", 11: "0:00.00"}, track, self.S * 10)
        self.assertEqual(kept, procs)

    def test_forgets_gone_pids(self):
        track = {}
        rdm.drop_stale({10: "orphan:x"}, {10: "0:00.00"}, track, 0)
        rdm.drop_stale({}, {}, track, 1)
        self.assertEqual(track, {})


class TranscriptTest(unittest.TestCase):
    def write(self, entries):
        f = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False)
        for e in entries:
            f.write(json.dumps(e) + "\n")
        f.close()
        self.addCleanup(os.unlink, f.name)
        return f.name

    PROMPT = {"type": "user", "message": {"content": "do it"}}
    ASSIST = {"type": "assistant", "message": {"content": [{"type": "text", "text": "ok"}]}}
    SUMMARY = {"type": "system", "subtype": "stop_hook_summary"}
    META = {"type": "last-prompt"}

    def test_missing_transcript_is_working(self):
        self.assertTrue(rdm.transcript_working("/nonexistent/x.jsonl", 0))

    def test_nothing_after_mark_is_working(self):
        p = self.write([self.PROMPT, self.ASSIST, self.SUMMARY])
        self.assertTrue(rdm.transcript_working(p, os.path.getsize(p)))

    def test_finished_turn(self):
        p = self.write([self.PROMPT, self.ASSIST, self.SUMMARY, self.META])
        self.assertFalse(rdm.transcript_working(p, 0))

    def test_running_turn(self):
        p = self.write([self.PROMPT, self.ASSIST])
        self.assertTrue(rdm.transcript_working(p, 0))

    def test_stop_hook_blocked(self):
        feedback = {"type": "user", "message": {"content": "Stop hook feedback:\nkeep going"}}
        p = self.write([self.PROMPT, self.ASSIST, feedback, self.SUMMARY, {"type": "api-request"}])
        self.assertTrue(rdm.transcript_working(p, 0))

    def test_interrupted(self):
        p = self.write([self.PROMPT, {"type": "user", "message": {"content": [{"type": "text", "text": "[Request interrupted by user]"}]}}])
        self.assertFalse(rdm.transcript_working(p, 0))

    def test_background_task_notification_after_stop(self):
        note = {"type": "user", "message": {"content": "<task-notification>done</task-notification>"}}
        p = self.write([self.PROMPT, self.ASSIST, self.SUMMARY, note])
        self.assertTrue(rdm.transcript_working(p, 0))


if __name__ == "__main__":
    unittest.main()
