package hooksetup

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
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

const exe = "/home/x/.local/libexec/dotfiles/dotops"

func events(t *testing.T, path string) object {
	t.Helper()
	return decode(t, decode(t, get(t, path))["hooks"])
}

func TestSettingsAddsManagedHooksOnceAndKeepsOthers(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".claude", "settings.json")
	other := `{"matcher":"Bash","hooks":[{"type":"command","command":"printf 'x && y'"}]}`
	input := `{"env":{"TEST_ONLY":"safe"},"permissions":{"deny":["Bash(a && b)"]},"hooks":{"PreToolUse":[` + other + `]}}`
	put(t, path, input, 0644)
	bin := filepath.Join(home, mekikiRelative)
	put(t, bin, "#!/bin/sh\ntouch \"$HOME/unexpected-run\"\n", 0700)
	changed, err := apply(home, exe, "darwin", io.Discard)
	if err != nil || !changed {
		t.Fatalf("apply: %v %v", changed, err)
	}
	if _, err := os.Stat(filepath.Join(home, "unexpected-run")); !os.IsNotExist(err) {
		t.Fatal("mekiki unexpectedly executed")
	}
	after := get(t, path)
	if meta, err := os.Stat(path); err != nil || meta.Mode().Perm() != 0600 {
		t.Fatal("settings mode not private")
	}
	if !bytes.Contains(after, []byte("Bash(a && b)")) || !bytes.Contains(after, []byte("TEST_ONLY")) {
		t.Fatalf("unrelated settings changed or HTML-escaped: %s", after)
	}
	hooks := events(t, path)
	for event, want := range map[string]string{"SessionStart": "job-failure-hook", "UserPromptSubmit": "awake-hook", "Stop": "awake-hook", "PreToolUse": "hook --format claude-code"} {
		if !bytes.Contains(hooks[event], []byte(want)) {
			t.Fatalf("%s lacks %s: %s", event, want, hooks[event])
		}
	}
	var pre []json.RawMessage
	if json.Unmarshal(hooks["PreToolUse"], &pre) != nil || len(pre) != 3 || !bytes.Contains(pre[2], []byte("simlock-guard")) {
		t.Fatalf("PreToolUse: %s", hooks["PreToolUse"])
	}
	if allow := decode(t, decode(t, after)["permissions"])["allow"]; !bytes.Contains(allow, []byte("Bash(simlock *)")) {
		t.Fatalf("simlock が許可に無い: %s", allow)
	}
	if !bytes.Contains(decode(t, after)["sandbox"], []byte("allowNewRepositories")) {
		t.Fatal("sandbox opt-in missing")
	}
	if changed, err := apply(home, exe, "darwin", io.Discard); err != nil || changed || !bytes.Equal(after, get(t, path)) {
		t.Fatal("second run not idempotent")
	}
}

func TestSettingsLinuxSkipsMacOnlyAndMissingMekiki(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".claude", "settings.json")
	if _, err := apply(home, exe, "linux", io.Discard); err != nil {
		t.Fatal(err)
	}
	hooks := events(t, path)
	if len(hooks) != 1 || hooks["SessionStart"] == nil {
		t.Fatalf("unexpected hooks on linux: %v", hooks)
	}
	if _, ok := decode(t, get(t, path))["sandbox"]; ok {
		t.Fatal("sandbox set outside Mac")
	}
}

func TestSettingsKeepsCustomizedGroups(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".claude", "settings.json")
	put(t, filepath.Join(home, mekikiRelative), "fixture", 0700)
	custom := `{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"` + mekikiCommand + `","timeout":4},{"type":"command","command":"custom"}]}]},"sandbox":{"allowNewRepositories":false}}`
	put(t, path, custom, 0600)
	if _, err := apply(home, exe, "darwin", io.Discard); err != nil {
		t.Fatal(err)
	}
	after := get(t, path)
	var pre []json.RawMessage
	if json.Unmarshal(events(t, path)["PreToolUse"], &pre) != nil || len(pre) != 2 {
		t.Fatal("custom mekiki group duplicated")
	}
	if !bytes.Contains(decode(t, after)["sandbox"], []byte("false")) {
		t.Fatal("explicit sandbox value changed")
	}
}

func TestSettingsRejectMalformedAndLinked(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".claude", "settings.json")
	for _, data := range []string{
		`{"hooks":{"SessionStart":null}}`,
		`{"hooks":[]}`,
		`{"hooks":{},"hooks":{}}`,
		`{"sandbox":[]}`,
		`{"sandbox":{}`,
	} {
		put(t, path, data, 0600)
		if _, err := apply(home, exe, "darwin", io.Discard); err == nil || string(get(t, path)) != data {
			t.Fatalf("invalid input changed: %q", data)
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
	if _, err := apply(home, exe, "linux", io.Discard); err == nil || string(get(t, target)) != `{"shouldRemain":true}` {
		t.Fatal("installer followed linked settings")
	}
}

func TestCodexHookKeepsOthers(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".codex", "hooks.json")
	put(t, path, `{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"rex"}]}]}}`, 0600)
	for i, want := range []bool{true, false} {
		if changed, err := apply(home, exe, "darwin", io.Discard); err != nil || changed != want {
			t.Fatal(i, changed, err)
		}
	}
	hooks := events(t, path)
	if !bytes.Contains(hooks["SessionStart"], []byte("rex")) || bytes.Count(hooks["PreToolUse"], []byte("simlock-guard --codex")) != 1 {
		t.Fatalf("%s", get(t, path))
	}
	other := setHome(t)
	put(t, filepath.Join(other, ".codex", "hooks.json"), `{}`, 0600)
	if _, err := apply(other, exe, "linux", io.Discard); err != nil || string(get(t, filepath.Join(other, ".codex", "hooks.json"))) != "{}" {
		t.Fatal("Mac 以外の Codex を変えた", err)
	}
}

func TestSettingsUsage(t *testing.T) {
	home := setHome(t)
	if code := ClaudeSettings([]string{"--install"}, nil, io.Discard, io.Discard); code != 2 {
		t.Fatalf("usage code %d", code)
	}
	if _, err := os.Stat(filepath.Join(home, ".claude")); !os.IsNotExist(err) {
		t.Fatal("usage error created settings")
	}
}

func TestMekikiInstall(t *testing.T) {
	home := setHome(t)
	path := filepath.Join(home, ".claude/settings.json")
	bin := filepath.Join(home, mekikiRelative)
	var stderr bytes.Buffer
	if _, err := apply(home, "dotops", "linux", &stderr); err != nil || !bytes.Contains(stderr.Bytes(), []byte("mekiki")) {
		t.Fatal(err, stderr.String())
	}
	put(t, path, "{}", 0600)
	check := func() {
		t.Helper()
		if _, err := apply(home, "dotops", "linux", io.Discard); err == nil || string(get(t, path)) != "{}" {
			t.Fatal("壊れた mekiki を見逃した")
		}
	}
	put(t, bin, "", 0600)
	check()
	if err := os.Remove(bin); err != nil {
		t.Fatal(err)
	}
	check()
	latest := filepath.Dir(bin)
	if err := os.Remove(latest); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("missing", latest); err != nil {
		t.Fatal(err)
	}
	check()
	if err := os.Mkdir(filepath.Join(filepath.Dir(latest), "missing"), 0700); err != nil {
		t.Fatal(err)
	}
	check()
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	check()
}
