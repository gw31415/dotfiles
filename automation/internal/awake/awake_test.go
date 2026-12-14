package awake

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestProcessClasses(t *testing.T) {
	n := func(pid, ppid int, name, args, tty string, group int) row {
		if group == 0 {
			group = pid
		}
		return row{pid, ppid, group, 501, tty, name, args}
	}
	rows := []row{n(1, 0, "launchd", "", "??", 0), n(10, 1, "rex", "/x/Rex Server.app/Contents/MacOS/rex server run", "??", 0),
		n(20, 10, "fish", "-fish", "ttys1", 0), n(21, 20, "nvim", "nvim", "ttys1", 0), n(22, 21, "lsp", "lsp", "??", 0), n(23, 21, "fish", "fish -c make", "??", 0), n(24, 23, "make", "make", "??", 0),
		n(31, 1, "tail", "tail x", "??", 30), n(32, 1, "chrome_crashpad_handler", "", "??", 30), n(40, 1, "claude", "claude", "??", 0),
		n(41, 40, "zsh", "zsh -c source /x/.claude/shell-snapshots/x", "??", 0), n(42, 41, "sleep", "sleep 9", "??", 0), n(50, 1, vm, vm, "??", 0)}
	want := map[int]string{23: "rex:fish", 24: "rex:fish", 31: "orphan:tail", 41: "claude:bash", 42: "claude:bash", 50: "cowork-vm"}
	if got := workProcesses(rows, 501); !reflect.DeepEqual(want, got) {
		t.Fatalf("work = %v", got)
	}
}
func TestStaleRequiresNoProgressAndCanResume(t *testing.T) {
	at := time.Now()
	p := map[int]string{1: "orphan:tail", 2: "rex:make"}
	track := map[int]tracked{}
	dropStale(p, map[int]string{1: "0"}, track, at)
	kept, newly := dropStale(p, map[int]string{1: "0"}, track, at.Add(30*time.Minute))
	if len(kept) != 1 || newly[1] != "orphan:tail" {
		t.Fatalf("%v %v", kept, newly)
	}
	kept, newly = dropStale(p, map[int]string{1: "1"}, track, at.Add(31*time.Minute))
	if len(kept) != 2 || len(newly) != 0 {
		t.Fatalf("%v %v", kept, newly)
	}
}
func TestTranscriptStates(t *testing.T) {
	before := `{"type":"assistant","message":{"content":"reply"}}` + "\n"
	done := `{"type":"system","subtype":"stop_hook_summary"}` + "\n"
	after := `{"type":"api-request"}` + "\n"
	interrupt := `{"type":"user","message":{"content":[{"text":"[Request interrupted by user]"}]}}` + "\n"
	for _, tc := range []struct {
		name, value string
		offset      int64
		want        bool
	}{
		{"running", before, 0, true}, {"stopped", before + done, 0, false}, {"reopened", before + done + after, 0, true}, {"interrupted", before + interrupt, 0, false}, {"new mark", before + done, int64(len(before + done)), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "log")
			if e := os.WriteFile(p, []byte(tc.value), 0600); e != nil {
				t.Fatal(e)
			}
			if got := transcriptWorking(p, tc.offset); got != tc.want {
				t.Fatalf("working=%v", got)
			}
		})
	}
}
func TestEventsAndLinger(t *testing.T) {
	m := workState{status: map[statusKey]string{}, remote: map[string]bool{}}
	feed := func(raw string) {
		var ev rexEvent
		if e := json.Unmarshal([]byte(raw), &ev); e != nil {
			t.Fatal(e)
		}
		m.event(ev)
	}
	feed(`{"type":"session_created","payload":{"session":{"session_id":"a","label":"claude-demo"}}}`)
	feed(`{"type":"session_event","payload":{"session_id":"a","event":{"type":"block_event","payload":{"block_id":"b","name":"program_status_changed","payload":{"id":"request-123","record":{"state":"working"}}}}}}`)
	at := time.Now()
	if ids, w := m.want(at); !w || !reflect.DeepEqual(ids, []string{"request-123"}) {
		t.Fatalf("%v %v", ids, w)
	}
	feed(`{"type":"session_destroyed","payload":{"session_id":"a"}}`)
	if ids, w := m.want(at.Add(299 * time.Second)); !w || len(ids) != 0 {
		t.Fatalf("%v %v", ids, w)
	}
	if _, w := m.want(at.Add(300 * time.Second)); w {
		t.Fatal("remote linger did not expire")
	}
}
func TestPromptAndSettings(t *testing.T) {
	dir := t.TempDir()
	at := time.Now()
	n := at
	e := awaitPrompt(dir, prompt{SID: "abc"}, os.Getpid(), func() time.Time { return n }, func(d time.Duration) { n = n.Add(d) }, func(path, id string, marked time.Time) bool {
		if id != "cc-abc" || filepath.Base(path) != "working" || marked.IsZero() {
			t.Fatal("wrong ACK contract")
		}
		return false
	})
	if e == nil || n.Sub(at) != gate {
		t.Fatalf("gate: %v / %v", e, n.Sub(at))
	}
	path := filepath.Join(dir, "settings.json")
	raw := `{"x":9007199254740993,"hooks":{"UserPromptSubmit":[{"matcher":"x","hooks":[{"type":"command","command":"unrelated"},{"type":"command","command":"/usr/bin/python3 $HOME/.config/mise/files/claude-awake-hook.py","timeout":15}]}]}}`
	if e = os.WriteFile(path, []byte(raw), 0600); e != nil {
		t.Fatal(e)
	}
	var out bytes.Buffer
	cmd := "'/home/fake/dotops' awake-hook"
	if e = install(path, cmd, &out); e != nil {
		t.Fatal(e)
	}
	b, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	for _, s := range []string{"unrelated", "9007199254740993", cmd} {
		if !strings.Contains(string(b), s) {
			t.Fatalf("lost %q", s)
		}
	}
	if !strings.Contains(string(b), "claude-awake-hook.py") {
		t.Fatal("removed customized hook")
	}
	out.Reset()
	if e = install(path, cmd, &out); e != nil || !strings.Contains(out.String(), "already installed") {
		t.Fatalf("%v %s", e, out.String())
	}
}
func TestDopaWireLease(t *testing.T) {
	for _, deny := range []bool{false, true} {
		t.Run(map[bool]string{true: "denied", false: "granted"}[deny], func(t *testing.T) {
			// A short relative path avoids Unix socket path length limits in the test harness.
			dir, e := os.MkdirTemp("/tmp", "awake-")
			if e != nil {
				t.Fatal(e)
			}
			defer os.RemoveAll(dir)
			sock := filepath.Join(dir, "d")
			listener, e := net.Listen("unix", sock)
			if e != nil {
				t.Fatal(e)
			}
			defer listener.Close()
			got := make(chan []string, 1)
			go func() {
				c, e := listener.Accept()
				if e != nil {
					got <- nil
					return
				}
				defer c.Close()
				scan := bufio.NewScanner(c)
				var methods []string
				defer func() { got <- methods }()
				for scan.Scan() {
					var req struct {
						ID, Method string
						Params     json.RawMessage
					}
					if json.Unmarshal(scan.Bytes(), &req) != nil {
						return
					}
					methods = append(methods, req.Method)
					reply := map[string]any{"id": req.ID, "result": struct{}{}}
					if req.Method == "session.acquire" {
						if string(req.Params) != `{"options":{"keepDisplayOn":false}}` {
							return
						}
						if deny {
							reply["error"] = "no lease"
						} else {
							reply["result"] = map[string]string{"sessionId": "test"}
						}
					}
					if json.NewEncoder(c).Encode(reply) != nil {
						return
					}
				}
			}()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			d, e := acquire(ctx, sock)
			if deny {
				if e == nil || d != nil {
					t.Fatal("denial produced lease")
				}
			} else {
				if e != nil || d.sid != "test" {
					t.Fatalf("lease: %v %v", d, e)
				}
				d.release(ctx)
			}
			select {
			case methods := <-got:
				expected := []string{"hello", "session.acquire"}
				if !deny {
					expected = append(expected, "session.release")
				}
				if !reflect.DeepEqual(methods, expected) {
					t.Fatalf("methods: %v", methods)
				}
			case <-ctx.Done():
				t.Fatal("socket was not closed")
			}
		})
	}
}

func TestMonitorClearsAckBeforeBlockedReacquire(t *testing.T) {
	dir, e := os.MkdirTemp("/tmp", "awake-")
	if e != nil {
		t.Fatal(e)
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "dopa")
	listener, e := net.Listen("unix", sock)
	if e != nil {
		t.Fatal(e)
	}
	defer listener.Close()
	endLease := make(chan struct{})
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		c, e := listener.Accept()
		if e != nil {
			return
		}
		defer c.Close()
		scan := bufio.NewScanner(c)
		for _, result := range []string{`{}`, `{"sessionId":"test"}`} {
			if !scan.Scan() {
				return
			}
			var request struct{ ID string }
			if json.Unmarshal(scan.Bytes(), &request) != nil {
				return
			}
			json.NewEncoder(c).Encode(map[string]any{"id": request.ID, "result": json.RawMessage(result)})
		}
		select {
		case <-endLease:
		case <-stop:
			return
		}
		c.Close()
		next, e := listener.Accept()
		if e != nil {
			return
		}
		defer next.Close()
		<-stop
	}()
	rexPath := filepath.Join(dir, "rex")
	script := `#!/bin/sh
 if [ "$1" = events ]; then
   printf '%s\n' '{"type":"session_event","payload":{"session_id":"a","event":{"type":"block_event","payload":{"block_id":"b","name":"program_status_changed","payload":{"id":"relay-check","record":{"state":"working"}}}}}}'
   exec /bin/sleep 30
 fi
 printf '%s\n' '{"sessions":[]}'
 `
	if e = os.WriteFile(rexPath, []byte(script), 0700); e != nil {
		t.Fatal(e)
	}
	cache := filepath.Join(dir, "cache")
	ack := filepath.Join(cache, "working")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- monitor(ctx, rex{rexPath}, cache, sock, func(...any) {}) }()
	defer func() {
		cancel()
		select {
		case e := <-done:
			if e != nil {
				t.Errorf("stop: %v", e)
			}
		case <-time.After(3 * time.Second):
			t.Error("monitor did not stop")
		}
	}()
	wait := func(want bool) {
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			b, e := os.ReadFile(ack)
			if e == nil && strings.Contains(string(b), "\nrelay-check\n") == want {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("ACK wanted=%v", want)
	}
	wait(true)
	close(endLease)
	wait(false)
}

func TestSettingsExactForwardAndRollback(t *testing.T) {
	modern := "'/x/dotops' awake-hook"
	custom := []any{
		map[string]any{"matcher": "x", "hooks": []any{map[string]any{"type": "command", "command": legacyCommand, "timeout": 15}}},
		map[string]any{"hooks": []any{map[string]any{"type": "command", "command": modern, "timeout": 15}, map[string]any{"type": "command", "command": "user command"}}},
		settingsGroup(legacyCommand+" --custom", 15),
		settingsGroup(modern, 16),
		settingsGroup(modern, 5),
		map[string]any{"hooks": []any{map[string]any{"type": "command", "command": modern, "timeout": 15, "if": "custom"}}},
	}
	fixture := func(cmd string) []byte {
		groups := append([]any{}, custom...)
		hooks := map[string]any{"UserPromptSubmit": groups, "PreToolUse": []any{settingsGroup(modern, 15)}}
		if cmd != "" {
			hooks["UserPromptSubmit"] = append(groups, settingsGroup(cmd, 15))
			hooks["Stop"] = []any{settingsGroup(cmd, 5)}
		}
		b, e := json.MarshalIndent(map[string]any{"hooks": hooks, "keep": json.Number("9007199254740993")}, "", "  ")
		if e != nil {
			t.Fatal(e)
		}
		return append(b, '\n')
	}
	path := filepath.Join(t.TempDir(), "settings.json")
	write := func(b []byte) {
		if e := os.WriteFile(path, b, 0600); e != nil {
			t.Fatal(e)
		}
	}
	check := func(w []byte) {
		t.Helper()
		b, e := os.ReadFile(path)
		if e != nil {
			t.Fatal(e)
		}
		if !bytes.Equal(b, w) {
			t.Fatalf("unexpected settings: %s", b)
		}
	}
	apply := func(back bool) {
		t.Helper()
		if e := updateSettings(path, modern, back, io.Discard); e != nil {
			t.Fatal(e)
		}
	}
	legacy, native := fixture(legacyCommand), fixture(modern)
	write(legacy)
	apply(false)
	check(native)
	apply(false)
	check(native)
	apply(true)
	check(legacy)
	apply(true)
	check(legacy)
	onlyCustom := fixture("")
	write(onlyCustom)
	apply(true)
	check(onlyCustom)
	missing := filepath.Join(t.TempDir(), "no-dir", "settings.json")
	if e := updateSettings(missing, modern, true, io.Discard); e != nil {
		t.Fatal(e)
	}
	if _, e := os.Stat(filepath.Dir(missing)); !os.IsNotExist(e) {
		t.Fatalf("rollback created absent settings directory: %v", e)
	}
}
