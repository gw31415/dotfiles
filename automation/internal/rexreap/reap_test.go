package rexreap

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const doneID = "session:00000000-0000-0000-0000-000000000001"
const otherID = "session:00000000-0000-0000-0000-000000000002"
const endPane = `{"last_exit":{"exit_code":0}}`

func writeFixture(t *testing.T, path, data string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(data), mode); err != nil {
		t.Fatal(err)
	}
}

func readFixture(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestRunWithSyntheticRex(t *testing.T) {
	for _, scenario := range []string{"first seen", "dry run", "completed", "renamed", "changed screen", "unsafe capture dir", "invalid listing", "invalid state", "duplicate blocks", "process unavailable"} {
		t.Run(scenario, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("PATH", home+":"+os.Getenv("PATH"))
			base := filepath.Join(home, ".local/state/rex-reap")
			state := filepath.Join(base, "state.json")
			captures := filepath.Join(base, "captures")
			capture := filepath.Join(captures, strings.TrimPrefix(doneID, "session:")+".log")
			trace := filepath.Join(home, "trace")
			t.Setenv("TRACE", trace)
			t.Setenv("CAPTURE", capture)
			t.Setenv("SCENARIO", "")
			bin := filepath.Join(home, "rex")
			t.Setenv("REX", bin)
			script := `#!/bin/sh
set -eu
[ "$1 $2 $3" = "--autostart=false --color never" ] || exit 86
shift 3
printf '%s\n' "$*" >> "$TRACE"
case "$1 $2" in
"ls --json")
 if [ "$SCENARIO" = 'invalid listing' ]; then printf '{"sessions":null}\n'; exit; fi
 label=rei-1a2b-done
 if [ "$SCENARIO" = renamed ] && grep -q '^capture ' "$TRACE"; then label=manual-done; fi
 printf '{"sessions":[{"session_id":"%s","label":"rei-blog-review"},{"session_id":"session:invalid","label":"claude-other"},{"session_id":"%s","label":"%s"}]}\n' 'OTHER_ID' 'DONE_ID' "$label"
 ;;
"block ls")
 [ "$3 $4 $5" = '-s DONE_ID --json' ] || exit 86
 if [ "$SCENARIO" = 'duplicate blocks' ]; then
   printf '{"blocks":[{"block_id":"block:b"},{"block_id":"block:b"}]}\n'
 else
   printf '{"blocks":[{"block_id":"block:b"}]}\n'
 fi
 ;;
"capture -s")
 [ "$3 $4 $5 $6 $7" = 'DONE_ID -b block:b --trim --unwrap' ] || exit 86
 if [ "$SCENARIO" = 'changed screen' ] && [ "$(grep -c '^capture ' "$TRACE")" -gt 1 ]; then
    printf 'changed\n'
 else
    printf 'terminal ✓\n'
 fi
 ;;
"block call")
 [ "$3 $4 $5 $6 $7" = '-s DONE_ID -b block:b process' ] || exit 86
 if [ "$SCENARIO" = 'process unavailable' ]; then exit 75; fi
 printf '%s\n' 'END_PANE'
 ;;
"kill DONE_ID")
 [ "$(cat "$CAPTURE")" = 'terminal ✓' ] || exit 87
 ;;
*) exit 86 ;;
esac
`
			script = strings.NewReplacer("OTHER_ID", otherID, "DONE_ID", doneID, "END_PANE", endPane).Replace(script)
			writeFixture(t, bin, script, 0700)
			writeFixture(t, filepath.Join(home, "ps"), "#!/bin/sh\nprintf '10 1 Ss+ pts/1 Mon Dec 14 06:00:00 2026 fish -fish\\n'\n", 0700)
			var stdout, stderr bytes.Buffer
			if code := Run(nil, &stdout, &stderr); code != 0 || stdout.Len() != 0 || stderr.Len() != 0 {
				t.Fatalf("first run: %d %q %q", code, stdout.String(), stderr.String())
			}
			if _, err := os.Stat(captures); !os.IsNotExist(err) {
				t.Fatalf("first sight must not capture: %v", err)
			}
			old, err := readState(state)
			if err != nil || old[doneID].Since == nil || len(old) != 1 {
				t.Fatalf("unexpected first sight: %v %v", old, err)
			}
			if scenario == "first seen" {
				return
			}
			record := old[doneID]
			*record.Since = 0
			if err := saveState(state, old); err != nil {
				t.Fatal(err)
			}
			if scenario == "invalid state" {
				writeFixture(t, state, "{broken", 0600)
			}
			prior := readFixture(t, state)
			if scenario == "unsafe capture dir" {
				if err := os.Mkdir(captures, 0700); err != nil {
					t.Fatal(err)
				}
				// umask 077 では mkdir だけだと拒否すべき 0755 の状態を作れない。
				if err := os.Chmod(captures, 0755); err != nil {
					t.Fatal(err)
				}
				info, err := os.Stat(captures)
				if err != nil {
					t.Fatal(err)
				}
				if got := info.Mode().Perm(); got != 0755 {
					t.Fatalf("unsafe capture fixture mode = %04o, want 0755", got)
				}
			}
			t.Setenv("SCENARIO", scenario)
			writeFixture(t, trace, "", 0600)
			stdout.Reset()
			stderr.Reset()
			var args []string
			if scenario == "dry run" {
				args = []string{"--dry-run"}
			}
			code := Run(args, &stdout, &stderr)
			calls := readFixture(t, trace)
			if strings.Contains(calls, otherID) || strings.Contains(calls, " -s session:invalid") {
				t.Fatalf("unmanaged session accessed:\n%s", calls)
			}
			if scenario == "completed" {
				if code != 0 || !strings.Contains(stdout.String(), "を消した") || !strings.Contains(calls, "kill "+doneID) {
					t.Fatalf("did not kill after saving: %d %s %s\n%s", code, stdout.String(), stderr.String(), calls)
				}
				if got := readFixture(t, capture); got != "terminal ✓\n" {
					t.Fatalf("capture = %q", got)
				}
				return
			}
			if strings.Contains(calls, "kill ") {
				t.Fatalf("unexpected kill:\n%s", calls)
			}
			if _, err := os.Stat(capture); !os.IsNotExist(err) {
				t.Fatalf("unexpected capture: %v", err)
			}
			switch scenario {
			case "dry run", "invalid listing", "invalid state":
				if got := readFixture(t, state); got != prior {
					t.Fatalf("state mutated: %q", got)
				}
			}
			switch scenario {
			case "dry run":
				if code != 0 || !strings.Contains(stdout.String(), "(dry-run)") {
					t.Fatalf("expected dry-run report: %d %s", code, stdout.String())
				}
			case "invalid state":
				if code != 1 || stderr.Len() == 0 {
					t.Fatalf("invalid state did not fail closed: %d %s", code, stderr.String())
				}
			case "unsafe capture dir":
				if code != 0 || !strings.Contains(stdout.String(), "画面を残せない") {
					t.Fatalf("capture failure not reported: %d %s", code, stdout.String())
				}
			}
		})
	}
}

func TestCaptureDoesNotFollowLinks(t *testing.T) {
	base := t.TempDir()
	state := filepath.Join(base, "state.json")
	captures := filepath.Join(base, "captures")
	if err := saveCapture(state, doneID, []string{"one", "two"}); err != nil {
		t.Fatal(err)
	}
	if err := saveCapture(state, otherID, []string{"other"}); err != nil {
		t.Fatal(err)
	}
	left := filepath.Join(captures, strings.TrimPrefix(doneID, "session:")+".log")
	right := filepath.Join(captures, strings.TrimPrefix(otherID, "session:")+".log")
	for path, mode := range map[string]os.FileMode{captures: 0700, left: 0600, right: 0600} {
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != mode {
			t.Fatalf("invalid mode %s %v", path, err)
		}
	}
	if err := os.Remove(left); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(right, left); err != nil {
		t.Fatal(err)
	}
	if err := saveCapture(state, doneID, []string{"next"}); err != nil {
		t.Fatal(err)
	}
	if readFixture(t, left) != "next" || readFixture(t, right) != "other" {
		t.Fatal("capture followed a link")
	}
	if err := saveCapture(state, "session:../escape", nil); err == nil {
		t.Fatal("accepted invalid ID")
	}
	other := t.TempDir()
	state = filepath.Join(other, "state.json")
	if err := os.Symlink(captures, filepath.Join(other, "captures")); err != nil {
		t.Fatal(err)
	}
	if err := saveCapture(state, doneID, nil); err == nil {
		t.Fatal("accepted symlinked capture directory")
	}
}

func TestDecideGraceAndIdleBoundaries(t *testing.T) {
	const first = 100.0
	for _, tc := range []struct {
		states   []string
		age      int
		fp       string
		eligible bool
	}{
		{[]string{"ended"}, 119, "a", false}, {[]string{"ended"}, 120, "a", true},
		{[]string{"prompt", "ended"}, 3599, "a", false}, {[]string{"prompt", "ended"}, 3600, "a", true},
		{[]string{"pager", "ended"}, 3599, "a", false}, {[]string{"pager", "ended"}, 3600, "a", true},
		{[]string{"pager", "running"}, 7200, "a", false}, {nil, 7200, "a", false},
		{[]string{"ended"}, 7200, "b", false},
	} {
		since := first
		ok, rec := decide(tc.states, tc.fp, record{"a", &since}, first+float64(tc.age))
		if ok != tc.eligible {
			t.Errorf("%v age %d: %v", tc.states, tc.age, ok)
		}
		if tc.fp != "a" && (rec.Since == nil || *rec.Since != first+float64(tc.age)) {
			t.Errorf("age not reset: %v", rec)
		}
	}
}

func TestClassifyPaneCases(t *testing.T) {
	row := func(pid, parent int, stat, tty, name, args string) string {
		return fmt.Sprintf("%d %d %s %s Mon Dec 14 06:00:00 2026 %s %s", pid, parent, stat, tty, name, args)
	}
	const tty = "pts/1"
	dash := row(10, 1, "Ss+", tty, "sh", "-sh")
	git := row(11, 10, "S+", tty, "git", "git show HEAD")
	wrapper := row(12, 11, "S+", tty, "sh", "/bin/sh -c hunk pager hunk pager")
	hunk := row(13, 12, "Sl+", tty, "hunk", "hunk pager")
	less := row(14, 13, "S+", tty, "less", "less -R")
	tree := []string{dash, git, wrapper, hunk, less}
	dashMeta := paneProcess{Child: identity{10, "dash"}, Foreground: identity{10, "dash"}}
	fish := row(10, 1, "Ss+", tty, "fish", "-fish")
	fishMeta := paneProcess{Child: identity{10, "fish"}, Foreground: identity{10, "fish"}}
	login := row(10, 1, "Ss", "ttys000", "login", "login -fp example")
	loginFish := row(11, 10, "S+", "ttys000", "fish", "-fish")
	loginMeta := paneProcess{Child: identity{10, "login"}, Foreground: identity{11, "fish"}}
	c := classifier{true, func(p process) []string { return strings.Fields(p.Args) }, func() string { return "less" }}
	for _, tc := range []struct {
		name         string
		meta         paneProcess
		rows         []string
		screen, want string
	}{
		{"masked Git pager", dashMeta, tree, "", "pager"},
		{"background process", dashMeta, append(append([]string{}, tree...), row(15, 1, "S", tty, "nvim", "nvim notes")), "", "running"},
		{"detached child", dashMeta, append(append([]string{}, tree...), row(15, 10, "S", "?", "nvim", "nvim notes")), "", "running"},
		{"suspended pager", dashMeta, append(append([]string{}, tree[:4]...), row(14, 13, "T+", tty, "less", "less -R")), "", "running"},
		{"redirected wrapper", dashMeta, []string{dash, git, wrapper + " > file", hunk}, "", "running"},
		{"Git external diff", dashMeta, []string{dash, git + " --ext-diff", wrapper, hunk}, "", "running"},
		{"Git output", dashMeta, []string{dash, git + " --output=path", wrapper, hunk}, "", "running"},
		{"duplicate PID", dashMeta, append(append([]string{}, tree...), dash), "", "running"},
		{"missing inventory", dashMeta, []string{"not a process"}, "", "running"},
		{"fish prompt", fishMeta, []string{fish}, "~\n" + fishPrompt, "prompt"},
		{"fish busy", fishMeta, []string{row(10, 1, "Ss+", tty, "fish", "fish -c read")}, fishPrompt, "running"},
		{"mac fish prompt", loginMeta, []string{login, loginFish}, fishPrompt, "prompt"},
		{"failed command", fishMeta, []string{fish}, "(´-_-) =3", "prompt"},
		{"mac failed command", loginMeta, []string{login, loginFish}, "(´-_-) =3", "prompt"},
		{"pending input", fishMeta, []string{fish}, "(´-_-) =3 echo", "running"},
		{"mac read", loginMeta, []string{login, loginFish}, "answer?", "running"},
		{"ended", paneProcess{LastExit: map[string]any{"exit_code": 0}}, nil, "", "ended"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, _ := c.pane(tc.meta, parseProcesses(strings.Join(tc.rows, "\n")), tc.screen); got != tc.want {
				t.Fatalf("state = %s, want %s", got, tc.want)
			}
		})
	}
	for _, command := range []string{"git show HEAD", "git show HEAD; make release", "git show HEAD && make release", "echo 'git show HEAD'", "git show HEAD > file"} {
		tc := c
		tc.argv = func(p process) []string {
			if p.PID == 10 {
				return []string{"sh", "-c", command}
			}
			return strings.Fields(p.Args)
		}
		rows := []string{row(10, 1, "Ss+", tty, "sh", "sh -c "+command), git, wrapper, hunk, less}
		want := "running"
		if command == "git show HEAD" {
			want = "pager"
		}
		got, _ := tc.pane(dashMeta, parseProcesses(strings.Join(rows, "\n")), "")
		if got != want {
			t.Errorf("%s: %s, want %s", command, got, want)
		}
	}
}

func TestEmptySessionGrace(t *testing.T) {
	dir := t.TempDir()
	r := reaper{rexPath: filepath.Join(dir, "rex"), statePath: filepath.Join(dir, "state.json"), now: 100}
	log := filepath.Join(dir, "kills")
	writeFixture(t, r.rexPath, `#!/bin/sh
case "$4" in
ls) echo '{"sessions":[{"session_id":"`+doneID+`","label":"dawn-atoll"}]}' ;;
window) echo '{"session_id":"`+doneID+`","label":"dawn-atoll","revision":2,"windows":[]}' ;;
block) echo "$BLOCKS" ;;
kill) echo "$5" >> "`+log+`" ;;
*) exit 1 ;;
esac
`, 0700)
	var out bytes.Buffer
	run := func(blocks string) {
		t.Setenv("BLOCKS", blocks)
		if r.run(false, true, &out, &out) != 0 {
			t.Fatal(out.String())
		}
		r.now += 300
	}
	const empty = `{"blocks":[]}`
	run(empty)
	run(`{"blocks":null}`)
	run(empty)
	run(`{"blocks":[{"block_id":"active"}]}`)
	run(empty)
	if _, err := os.Stat(log); !os.IsNotExist(err) {
		t.Fatal("premature kill")
	}
	run(empty)
	if readFixture(t, log) != doneID+"\n" {
		t.Fatal(out.String())
	}
}
