//go:build linux

package agentledger

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

var rev = strings.Repeat("a", 40)

func testLedger(t *testing.T) (ledger, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "jobs.sqlite3")
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return ledger{db: db, ttl: 10}, path
}

func apply(t *testing.T, l ledger, role string, uid, now int64, json string, wantState string, wantErr string) jobRow {
	t.Helper()
	r, err := decodeRequest([]byte(json))
	if err != nil {
		t.Fatal(err)
	}
	data, err := l.handle(role, uid, r, now)
	if wantErr != "" {
		if err == nil || err.Error() != wantErr {
			t.Fatalf("%s: expected %q, got %v", json, wantErr, err)
		}
		return jobRow{}
	}
	if err != nil {
		t.Fatalf("%s: %v", json, err)
	}
	j, ok := data.(jobRow)
	if !ok || j.State != wantState {
		t.Fatalf("%s: expected %q, got %+v", json, wantState, data)
	}
	return j
}

func TestFencingAndReplay(t *testing.T) {
	l, _ := testLedger(t)
	register := fmt.Sprintf(`{"op":"register","job":"alpha","base":"%s","checkpoint":"first"}`, rev)
	claim := `{"op":"claim","job":"alpha"}`
	submit := fmt.Sprintf(`{"op":"submit","job":"alpha","attempt":2,"revision":"%s","checkpoint":"next"}`, rev)
	verify := fmt.Sprintf(`{"op":"verify","job":"alpha","attempt":2,"revision":"%s","event":"probe","result":"passed"}`, rev)
	apply(t, l, "operator", 1, 100, register, "queued", "")
	first := apply(t, l, "worker", 2, 100, claim, "running", "")
	repeat := apply(t, l, "worker", 2, 103, claim, "running", "")
	if first.Attempt != 1 || repeat.Attempt != 1 || *repeat.Until != 110 {
		t.Fatalf("claim retry extended lease: %+v", repeat)
	}
	apply(t, l, "worker", 3, 109, claim, "", "job not claimable")
	second := apply(t, l, "worker", 3, 110, claim, "running", "")
	if second.Attempt != 2 {
		t.Fatal("expiry did not fence old attempt")
	}
	apply(t, l, "worker", 2, 110, submit, "", "lease not held")
	apply(t, l, "worker", 3, 111, submit, "review", "")
	apply(t, l, "operator", 1, 112, verify, "", "operation not permitted")
	apply(t, l, "verifier", 4, 112, verify, "done", "")
	apply(t, l, "worker", 3, 113, submit, "done", "")
	apply(t, l, "verifier", 4, 113, verify, "done", "")
	apply(t, l, "verifier", 4, 114, strings.Replace(verify, "passed", "failed", 1), "", "conflicting replay")
}
func TestClaimIsFencedAcrossConnections(t *testing.T) {
	l, path := testLedger(t)
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	apply(t, l, "operator", 1, 100, fmt.Sprintf(`{"op":"register","job":"alpha","base":"%s","checkpoint":"first"}`, rev), "queued", "")
	start := make(chan struct{})
	result := make(chan error, 2)
	var wg sync.WaitGroup
	for i, c := range []ledger{l, {db: db, ttl: 10}} {
		wg.Add(1)
		go func(i int, c ledger) {
			defer wg.Done()
			<-start
			r, _ := decodeRequest([]byte(`{"op":"claim","job":"alpha"}`))
			_, e := c.handle("worker", int64(10+i), r, 101)
			result <- e
		}(i, c)
	}
	close(start)
	wg.Wait()
	close(result)
	ok, rejected := 0, 0
	for err := range result {
		if err == nil {
			ok++
		} else if err.Error() == "job not claimable" {
			rejected++
		} else {
			t.Fatal(err)
		}
	}
	if ok != 1 || rejected != 1 {
		t.Fatalf("success=%d rejected=%d", ok, rejected)
	}
}
func TestPythonCompatibility(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 required for baseline interoperability test")
	}
	baseline := legacyScript(t)
	path := filepath.Join(t.TempDir(), "jobs.sqlite3")
	script := `
import os
import runpy
import sys
ledger = runpy.run_path(sys.argv[1])["Ledger"](sys.argv[2], 10)
if sys.argv[3] == "register":
  assert ledger.handle("operator", 1, {"op": "register", "job": "alpha", "base": "a"*40, "checkpoint": "first"}, 100)["state"] == "queued"
else:
  j = ledger.handle("worker", 2, {"op": "renew", "job": "alpha", "attempt": 1}, 101)
  assert j["state"] == "running" and j["until"] == 111 and j["owner"] == 2
`
	run := func(action string) {
		t.Helper()
		cmd := exec.Command(python, "-B", "-c", script, baseline, path, action)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s: %v %s", action, err, out)
		}
	}
	run("register")
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	apply(t, ledger{db: db, ttl: 10}, "worker", 2, 100, `{"op":"claim","job":"alpha"}`, "running", "")
	db.Close()
	run("renew")
}
func TestSocketUsesKernelUIDAndBounds(t *testing.T) {
	l, _ := testLedger(t)
	dir, err := os.MkdirTemp("", "led-sock-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "sock")
	socket, err := listen(path, os.Getegid())
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	info, err := os.Lstat(path)
	if err != nil || info.Mode().Perm() != 0660 {
		t.Fatalf("unexpected socket mode %v, %v", info, err)
	}
	use := func(roles map[int64]string, req, want string, code int) {
		t.Helper()
		done := make(chan error, 1)
		go func() {
			p, e := socket.AcceptUnix()
			if e == nil {
				handlePeer(p, l, roles)
				p.Close()
			}
			done <- e
		}()
		var out strings.Builder
		got, err := call(path, req, &out)
		if err != nil || got != code || !strings.Contains(out.String(), want) {
			t.Fatalf("code=%d output=%q err=%v", got, out.String(), err)
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	use(map[int64]string{}, `{"op":"list"}`, "peer not permitted", 1)
	roles := map[int64]string{int64(os.Geteuid()): "operator"}
	use(roles, `{"op":"list"}`, `"jobs":[]`, 0)
	use(roles, `{"op":"list","op":"list"}`, "duplicate fields", 1)
	use(roles, strings.Repeat("x", maxPacket+1), "invalid request size", 1)
	if p, err := net.Dial("unix", path); err == nil {
		p.Close()
		t.Fatal("stream socket must not connect")
	}
}
func TestGoAndPythonUnixPacket(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 required for baseline interoperability test")
	}
	l, _ := testLedger(t)
	dir, err := os.MkdirTemp("", "led-py-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "socket")
	listener, err := listen(path, os.Getegid())
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan error, 1)
	go func() {
		p, err := listener.AcceptUnix()
		if err == nil {
			handlePeer(p, l, map[int64]string{int64(os.Geteuid()): "operator"})
			p.Close()
		}
		done <- err
	}()
	py := exec.Command(python, "-B", legacyScript(t), "request", "--socket", path, `{"op":"list"}`)
	b, err := py.CombinedOutput()
	if err != nil || !strings.Contains(string(b), `"jobs": []`) {
		t.Fatalf("Python client: %s: %v", b, err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
func TestFailedVerdictReturnsCheckpointForNextAttempt(t *testing.T) {
	l, _ := testLedger(t)
	makeRevision := func(pattern string) string { return fmt.Sprintf(pattern, rev) }
	apply(t, l, "operator", 1, 100, makeRevision(`{"op":"register","job":"alpha","base":"%s","checkpoint":"first"}`), "queued", "")
	claim := `{"op":"claim","job":"alpha"}`
	apply(t, l, "worker", 2, 100, claim, "running", "")
	apply(t, l, "worker", 2, 102, makeRevision(`{"op":"submit","job":"alpha","attempt":1,"revision":"%s","checkpoint":"prior-attempt"}`), "review", "")
	apply(t, l, "verifier", 3, 103, makeRevision(`{"op":"verify","job":"alpha","attempt":1,"revision":"%s","event":"probe","result":"failed"}`), "queued", "")
	next := apply(t, l, "worker", 4, 104, claim, "running", "")
	if next.Attempt != 2 || next.Checkpoint != "prior-attempt" || next.Revision != nil {
		t.Fatalf("failed verdict lost checkpoint or retained old revision: %+v", next)
	}
}

func legacyScript(t *testing.T) string {
	t.Helper()
	if p := os.Getenv("LEDGER_LEGACY_SCRIPT"); p != "" {
		if _, err := os.Stat(p); err != nil {
			t.Fatal(err)
		}
		return p
	}
	t.Skip("set LEDGER_LEGACY_SCRIPT to exercise the historical Python implementation")
	return ""
}
