package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// fakeDotops refuses any command that contains "simctl boot".
func fakeDotops(t *testing.T) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	path := filepath.Join(home, guardPath)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	fake := "#!/bin/sh\n[ \"$*\" = 'simlock-guard --check' ] || exit 2\nif grep -q 'simctl.*boot'; then echo 'use simlock'; exit 3; fi\n"
	if err := os.WriteFile(path, []byte(fake), 0o700); err != nil {
		t.Fatal(err)
	}
}

func TestGuardRex(t *testing.T) {
	ctx := context.Background()
	boot := [][]string{
		{"send", "-s", "claude-1a2b-x", "xcrun simctl boot X", "Enter"},
		{"run", "--", "xcrun", "simctl", "boot", "X"},
		{"new", "claude-1a2b-x", "--", "sh", "-c", "xcrun simctl boot X"},
	}
	t.Setenv("HOME", t.TempDir())
	for _, argv := range boot {
		if err := guardRex(ctx, argv, ""); err != nil {
			t.Errorf("without dotops %q: %v", argv, err)
		}
	}
	fakeDotops(t)
	for _, argv := range boot {
		if err := guardRex(ctx, argv, ""); err == nil || !strings.Contains(err.Error(), "use simlock") {
			t.Errorf("%q: %v", argv, err)
		}
	}
	if err := guardRex(ctx, []string{"send", "-s", "x"}, "xcrun simctl boot X\n"); err == nil {
		t.Error("stdin of send was not checked")
	}
	for _, argv := range [][]string{{"list"}, {"send", "-s", "x", "simlock status", "Enter"}} {
		if err := guardRex(ctx, argv, ""); err != nil {
			t.Errorf("%q: %v", argv, err)
		}
	}
}

func TestExecScriptRefusesGoingAroundSimlock(t *testing.T) {
	if _, err := exec.LookPath("pmset"); err == nil {
		t.Skip("on a Mac the script waits for dopa")
	}
	fakeDotops(t)
	run := func(command string) string {
		out, _ := exec.Command("sh", "-c", execScript("__relay_exit_test", "テスト"), "sh", command, "テスト").CombinedOutput()
		return string(out)
	}
	if out := run("echo ran; : xcrun simctl boot X"); strings.Contains(out, "ran\n") || !strings.Contains(out, "use simlock") || !strings.Contains(out, "__relay_exit_test:126 bg=0") {
		t.Errorf("not refused: %q", out)
	}
	if out := run("echo ran"); !strings.Contains(out, "ran\n") || !strings.Contains(out, "__relay_exit_test:0") {
		t.Errorf("not run: %q", out)
	}
}
