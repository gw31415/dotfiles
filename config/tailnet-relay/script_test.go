package main

import (
	"context"
	"os/exec"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestExitResultKeepsWhatCameAfter(t *testing.T) {
	m := "__relay_exit_abcd"
	got, ok := exitResult("hello\n"+m+":3 bg=1\nlater\n", m)
	if !ok || got != "hello\nlater\n[exit 3]" {
		t.Fatalf("got %q %v", got, ok)
	}
	if n := leftBehind("x\n"+m+":0 bg=2\n", m); n != 2 {
		t.Fatalf("bg = %d", n)
	}
	if n := leftBehind("x\n"+m+":0\n", m); n != 0 {
		t.Fatalf("old marker bg = %d", n)
	}
}

func TestExecScriptRunsGitWithoutPagerOnPTY(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires util-linux script")
	}
	if _, err := exec.LookPath("pmset"); err == nil {
		t.Skip("on a Mac the script waits for dopa")
	}
	for _, bin := range []string{"script", "git"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skipf("%s unavailable: %v", bin, err)
		}
	}
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	t.Setenv("GIT_CONFIG_SYSTEM", "/dev/null")
	repo := t.TempDir()
	for _, args := range [][]string{
		{"init", "-q"},
		{"-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "original", "--allow-empty"},
		{"config", "core.pager", "sed s/original/configured/"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	const marker = "__relay_exit_pager"
	t.Setenv("SHELL", "/bin/sh")
	t.Setenv("RELAY_TEST_WRAPPER", execScript(marker, "テスト"))
	for _, tc := range []struct {
		name     string
		git      string
		wantLine string
	}{
		{"default", "git log -1 --format=%s", "original"},
		{"explicit override", "GIT_PAGER='sed s/original/explicit/' git log -1 --format=%s", "explicit"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("RELAY_TEST_PAYLOAD", "test -t 1 || exit 99; "+tc.git+" || exit 98; printf 'PAGER=%s\\n' "+`"$PAGER"`+"; exit 7")
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, "script", "-qe", "-c", `unset GIT_PAGER; PAGER=fixture-pager exec sh -c "$RELAY_TEST_WRAPPER" sh "$RELAY_TEST_PAYLOAD" テスト`, "/dev/null")
			cmd.Dir = repo
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("%v: %s", err, out)
			}
			screen := strings.ReplaceAll(string(out), "\r", "")
			_, ok := exitResult(screen, marker)
			if !ok || !strings.Contains(screen, tc.wantLine+"\nPAGER=cat\n") || !strings.Contains(screen, "\nエラー終了  "+marker+":7 bg=0\n") {
				t.Fatalf("unexpected terminal output: %q", screen)
			}
		})
	}
}

// The script waits for what the command left running, and only then exits.
func TestExecScriptWaitsForLeftBehind(t *testing.T) {
	if _, err := exec.LookPath("pmset"); err == nil {
		t.Skip("on a Mac the script waits for dopa")
	}
	m := "__relay_exit_test"
	start := time.Now()
	// setsid gives the script its own process group, as Rex does for a terminal's child.
	out, err := exec.Command("setsid", "sh", "-c", execScript(m, "テスト"), "sh", "sleep 6 >/dev/null 2>&1 & echo started; exit 4", "テスト").CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if !strings.Contains(string(out), m+":4 bg=1") {
		t.Fatalf("no marker with bg=1: %q", out)
	}
	if d := time.Since(start); d < 5*time.Second {
		t.Fatalf("returned after %s, before the background job ended", d)
	}
	if !strings.Contains(string(out), "\033]7501;state=working:id=relay-test:title=44OG44K544OI:msg=44OG44K544OI\007") || !strings.HasSuffix(string(out), "\033]7501;state=idle:id=relay-test\007") {
		t.Fatalf("working/clear reports missing: %q", out)
	}
}

func TestVisibleTaskWithoutChangingCommandOutput(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("setsid")
	}
	const marker = "__relay_exit_readable"
	title := taskTitle("契約テスト", "rei-1a2b-demo")
	if title != "契約テスト" || taskTitle("", "rei-1a2b-test-client") != "test client" {
		t.Fatal("作業名")
	}
	for _, bad := range []string{"a\nB", "a\033]2;foo", "'$(pwd)'", "x\u202ey", strings.Repeat("あ", 49)} {
		if taskTitle(bad, "") != "コマンド" {
			t.Fatalf("危険なタイトル: %q", bad)
		}
	}
	for _, tc := range []struct{ cmd, tag, want string }{
		{"echo hidden >/dev/null 2>&1", "完了", "\n[exit 0]"},
		{"printf '{\"n\":1}'; exit 7", "エラー終了", "{\"n\":1}\n[exit 7]"},
		{"echo '▶ 実行中　契約テスト'", "完了", "▶ 実行中　契約テスト\n[exit 0]"},
	} {
		data, err := exec.Command("setsid", "sh", "-c", execScript(marker, title), "sh", tc.cmd, title).CombinedOutput()
		if err != nil {
			t.Fatalf("開始失敗: %v", err)
		}
		screen := string(data)
		if !strings.Contains(screen, "▶ 実行中　契約テスト\n") || !strings.Contains(screen, "\n"+tc.tag+"  "+marker) || strings.Contains(screen, "hidden") {
			t.Fatal(screen)
		}
		_, screen, _ = strings.Cut(screen, "\007")
		screen, _, _ = strings.Cut(screen, "\033]")
		term := execTerm{heading: title}
		got, ok := exitResult(term.commandOutput(screen, marker), marker)
		if !ok || got != tc.want {
			t.Errorf("出力が変化: %q != %q", got, tc.want)
		}
	}
}
