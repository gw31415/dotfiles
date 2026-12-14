package hooksetup

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func setHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	return home
}

func put(t *testing.T, path, body string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
}

func get(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func decode(t *testing.T, data []byte) object {
	t.Helper()
	doc, err := parseObject(data)
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestMekikiRegistrationDoesNotExecuteOrTouchUnrelatedHooks(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".claude", "settings.json")
	getGroup := func(command string) []byte {
		t.Helper()
		return []byte(`{"matcher":"Bash","hooks":[{"type":"command","command":"` + command + `"}]}`)
	}
	gold := string(getGroup(mekikiCommand))
	other := string(getGroup("printf 'mekiki hook'"))
	input := `{"env":{"TEST_ONLY":"safe"},"permissions":{"deny":["Bash(example)"]},"hooks":{"Stop":[],"PreToolUse":[` + gold + `,` + other + `,` + gold + `]}}`
	put(t, path, input, 0644)
	var stdout, stderr bytes.Buffer
	status := func() int {
		stdout.Reset()
		stderr.Reset()
		return Mekiki([]string{"--install"}, strings.NewReader("ignore me"), &stdout, &stderr)
	}
	if code := status(); code != 0 || !strings.Contains(stdout.String(), "skipped") || string(get(t, path)) != input {
		t.Fatalf("missing Mekiki did not skip unchanged: %d %s", code, &stdout)
	}

	bin := filepath.Join(home, mekikiRelative)
	put(t, bin, "#!/bin/sh\ntouch \"$HOME/unexpected-run\"\n", 0700)
	if code := status(); code != 0 || !strings.Contains(stdout.String(), "hook installed") {
		t.Fatalf("install failed: %d %q %q", code, &stdout, &stderr)
	}
	if _, err := os.Stat(filepath.Join(home, "unexpected-run")); !os.IsNotExist(err) {
		t.Fatal("Mekiki unexpectedly executed")
	}
	after := get(t, path)
	meta, err := os.Stat(path)
	if err != nil || meta.Mode().Perm() != 0600 {
		t.Fatalf("settings mode not private: %v", err)
	}
	oldDoc, newDoc := decode(t, []byte(input)), decode(t, after)
	oldHooks, newHooks := decode(t, oldDoc["hooks"]), decode(t, newDoc["hooks"])
	var got []json.RawMessage
	if err := json.Unmarshal(newHooks["PreToolUse"], &got); err != nil || len(got) != 2 {
		t.Fatalf("expected one owned hook and one unrelated hook: %s", newHooks["PreToolUse"])
	}
	exact, _ := managedMekiki(got[0])
	if !exact || !strings.Contains(string(got[1]), "printf 'mekiki hook'") {
		t.Fatal("incorrect hook registration")
	}
	for _, key := range []string{"env", "permissions"} {
		var l, r bytes.Buffer
		if err := json.Compact(&l, oldDoc[key]); err != nil {
			t.Fatal(err)
		}
		if err := json.Compact(&r, newDoc[key]); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(l.Bytes(), r.Bytes()) {
			t.Fatalf("%s changed", key)
		}
	}
	if !bytes.Equal(oldHooks["Stop"], newHooks["Stop"]) {
		t.Fatal("another hook event changed")
	}
	if code := status(); code != 0 || !strings.Contains(stdout.String(), "already installed") || !bytes.Equal(after, get(t, path)) {
		t.Fatal("second run not idempotent")
	}
}

func TestMekikiKeepsCustomizedAndInstallsMissingHook(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".claude", "settings.json")
	put(t, filepath.Join(home, mekikiRelative), "fixture", 0700)
	if code := Mekiki([]string{"--install"}, nil, io.Discard, io.Discard); code != 0 {
		t.Fatal("fresh install did not succeed")
	}
	doc := decode(t, get(t, path))
	hooks := decode(t, doc["hooks"])
	var groups []json.RawMessage
	if err := json.Unmarshal(hooks["PreToolUse"], &groups); err != nil || len(groups) != 1 {
		t.Fatalf("PreToolUse %s", hooks["PreToolUse"])
	}
	if exact, _ := managedMekiki(groups[0]); !exact {
		t.Fatal("managed command wasn't installed")
	}

	custom := `{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"` + mekikiCommand + `","timeout":4},{"type":"command","command":"custom"}]}]}}`
	put(t, path, custom, 0600)
	if code := Mekiki([]string{"--install"}, nil, io.Discard, io.Discard); code != 0 || string(get(t, path)) != custom {
		t.Fatal("custom group was overwritten or duplicated")
	}
}

func TestSandboxAddsOnlyAbsentOptInAndKeepsExplicitValue(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".claude", "settings.json")
	old := `{"sandbox":{"enabled":false,"network":{"allowedDomains":["example.test"]}},"permissions":{"deny":["Bash(example)"]}}`
	put(t, path, old, 0644)
	var out, stderr bytes.Buffer
	if code := installSandbox(&out, &stderr); code != 0 || !strings.Contains(out.String(), "installed") {
		t.Fatalf("isolated install failed %d %s %s", code, &out, &stderr)
	}
	after := get(t, path)
	doc := decode(t, after)
	fields := decode(t, doc["sandbox"])
	if string(fields["enabled"]) != "false" || string(fields["allowNewRepositories"]) != "true" ||
		len(fields) != 3 || !bytes.Contains(fields["network"], []byte("example.test")) || !bytes.Contains(doc["permissions"], []byte("Bash(example)")) {
		t.Fatalf("unexpected sandbox/settings change: %s", after)
	}
	for _, val := range []string{"false", "true"} {
		explicit := `{"sandbox":{"enabled":true,"allowNewRepositories":` + val + `}}`
		put(t, path, explicit, 0600)
		if code := installSandbox(io.Discard, io.Discard); code != 0 || string(get(t, path)) != explicit {
			t.Fatalf("changed explicit %s", val)
		}
	}
	if runtime.GOOS != "darwin" {
		put(t, path, old, 0600)
		if code := Sandbox([]string{"--install"}, nil, io.Discard, io.Discard); code != 0 || string(get(t, path)) != old {
			t.Fatal("wrapper applied policy outside Mac")
		}
	}
}

func TestInstallersRejectMalformedAndLinkedSettings(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".claude", "settings.json")
	put(t, filepath.Join(home, mekikiRelative), "fixture", 0700)
	run := func() int { return Mekiki([]string{"--install"}, nil, io.Discard, io.Discard) }
	sandbox := func() int { return installSandbox(io.Discard, io.Discard) }
	for _, entry := range []struct {
		data string
		run  func() int
	}{
		{`{"hooks":{"PreToolUse":null}}`, run},
		{`{"hooks":[]}`, run},
		{`{"hooks":{},"hooks":{}}`, run},
		{`{"sandbox":[]}`, sandbox},
		{`{"sandbox":{"enabled":true,"enabled":false}}`, sandbox},
		{`{"sandbox":{}`, sandbox},
	} {
		put(t, path, entry.data, 0600)
		if code := entry.run(); code != 1 || string(get(t, path)) != entry.data {
			t.Fatalf("invalid input changed: %q", entry.data)
		}
	}
	target := filepath.Join(home, "separate")
	put(t, target, `{"shouldRemain":true}`, 0600)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	if run() != 1 || sandbox() != 1 || string(get(t, target)) != `{"shouldRemain":true}` {
		t.Fatal("installer followed linked settings")
	}
}

func TestInvalidArgumentsDoNotCreateSettings(t *testing.T) {
	home := setHome(t)
	if code := Mekiki(nil, nil, io.Discard, io.Discard); code != 2 {
		t.Fatalf("Mekiki usage code %d", code)
	}
	if code := Sandbox([]string{"--install", "extra"}, nil, io.Discard, io.Discard); code != 2 {
		t.Fatalf("Sandbox usage code %d", code)
	}
	if _, err := os.Stat(filepath.Join(home, ".claude")); !os.IsNotExist(err) {
		t.Fatal("usage error created settings")
	}
}
