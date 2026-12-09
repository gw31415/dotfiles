package main

import (
	"os/exec"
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

// The script waits for what the command left running, and only then exits.
func TestExecScriptWaitsForLeftBehind(t *testing.T) {
	if _, err := exec.LookPath("pmset"); err == nil {
		t.Skip("on a Mac the script waits for dopa")
	}
	m := "__relay_exit_test"
	start := time.Now()
	// setsid gives the script its own process group, as Rex does for a terminal's child.
	out, err := exec.Command("setsid", "sh", "-c", execScript(m), "sh", "sleep 6 >/dev/null 2>&1 & echo started; exit 4").CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if !strings.Contains(string(out), m+":4 bg=1") {
		t.Fatalf("no marker with bg=1: %q", out)
	}
	if d := time.Since(start); d < 5*time.Second {
		t.Fatalf("returned after %s, before the background job ended", d)
	}
	if !strings.Contains(string(out), "\033]7501;state=working:id=relay-test\007") || !strings.HasSuffix(string(out), "\033]7501;state=idle:id=relay-test\007") {
		t.Fatalf("working/clear reports missing: %q", out)
	}
}
