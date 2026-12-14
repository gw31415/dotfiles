package jobfailure

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeFixture(t *testing.T, path string, data []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, data, mode); err != nil {
		t.Fatal(err)
	}
}

func readFixture(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func fakeGH(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", home)
	t.Setenv("FIXTURES", home)
	t.Setenv("XDG_STATE_HOME", home)
	t.Setenv("JOB_FAILURE_OWNER", "fixture")
	t.Setenv("GH_HOST", "untrusted.invalid")
	script := `#!/bin/sh
set -eu
test "$GH_HOST" = github.com
test "$GH_PROMPT_DISABLED" = 1
if test -e "$FIXTURES/fail"; then
  echo PRIVATE_GITHUB_ERROR >&2
  exit 1
fi
case "$1" in
api)
  test "$PWD" = "$FIXTURES/job-failure-intake"
  test "$*" = "api --hostname github.com --method GET search/issues -f q=user:fixture is:issue is:open label:job-failure -F per_page=100 -F ${12} --jq {total_count,incomplete_results,items:[.items[]|{number,repository_url}]}"
  case "${12}" in page=1|page=2) ;; *) exit 1;; esac
  exec /bin/cat "$FIXTURES/${12}"
  ;;
search)
  test "$*" = "search issues --owner gw31415 --label job-failure --state open --limit 20 --json number,repository"
  exec /bin/cat "$FIXTURES/hook"
  ;;
*) exit 1 ;;
esac
`
	writeFixture(t, filepath.Join(home, "gh"), []byte(script), 0700)
	return home
}

func writePage(t *testing.T, dir string, page, total int, incomplete bool, rows []searchRow) {
	t.Helper()
	if rows == nil {
		rows = []searchRow{}
	}
	data, err := json.Marshal(searchPage{&total, &incomplete, rows})
	if err != nil {
		t.Fatal(err)
	}
	writeFixture(t, filepath.Join(dir, fmt.Sprintf("page=%d", page)), data, 0600)
}

func fixtureRow(repo string, n int64) searchRow {
	return searchRow{repositoryOrigin + repo, n}
}

func TestIntakeProducesPrivateSortedStableIdentitySnapshot(t *testing.T) {
	home := fakeGH(t)
	writePage(t, home, 1, 3, false, []searchRow{
		fixtureRow("fixture/Z", 1), fixtureRow("Fixture/Alpha", 10), fixtureRow("fixture/alpha", 2),
	})
	var stdout, stderr bytes.Buffer
	if code := Run(nil, &stdout, &stderr); code != 0 || stderr.Len() != 0 || !strings.Contains(stdout.String(), "3 件") {
		t.Fatalf("code %d stdout %q stderr %q", code, &stdout, &stderr)
	}
	state := filepath.Join(home, "job-failure-intake")
	snap := filepath.Join(state, "open.json")
	expected := "{\n  \"schema\": 1,\n  \"open_issues\": [\n    {\n      \"repository\": \"fixture/alpha\",\n      \"number\": 2\n    },\n    {\n      \"repository\": \"fixture/alpha\",\n      \"number\": 10\n    },\n    {\n      \"repository\": \"fixture/z\",\n      \"number\": 1\n    }\n  ]\n}\n"
	if got := string(readFixture(t, snap)); got != expected {
		t.Fatalf("snapshot = %q", got)
	}
	for path, mode := range map[string]os.FileMode{state: 0700, snap: 0600} {
		meta, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if meta.Mode().Perm() != mode {
			t.Fatalf("mode of %s = %04o", path, meta.Mode().Perm())
		}
	}
	if Run(nil, io.Discard, io.Discard) != 0 || string(readFixture(t, snap)) != expected {
		t.Fatal("repeat changed snapshot bytes")
	}
	writePage(t, home, 1, 0, false, nil)
	if Run(nil, io.Discard, io.Discard) != 0 || !bytes.Contains(readFixture(t, snap), []byte("\"open_issues\": []")) {
		t.Fatal("complete empty result did not clear snapshot")
	}
}

func TestIntakeRefusesUnreliableResultsWithoutOverwriting(t *testing.T) {
	home := fakeGH(t)
	writePage(t, home, 1, 1, false, []searchRow{fixtureRow("fixture/example", 1)})
	if Run(nil, io.Discard, io.Discard) != 0 {
		t.Fatal("baseline run failed")
	}
	snap := filepath.Join(home, "job-failure-intake", "open.json")
	baseline := readFixture(t, snap)
	pagePath := filepath.Join(home, "page=1")
	hundred := make([]searchRow, 100)
	for i := range hundred {
		hundred[i] = fixtureRow("fixture/example", int64(i+1))
	}
	check := func(t *testing.T) {
		t.Helper()
		var out, errOut bytes.Buffer
		if code := Run(nil, &out, &errOut); code != 1 || out.Len() != 0 ||
			!strings.Contains(errOut.String(), "前回の一覧は変更していません") || strings.Contains(errOut.String(), "PRIVATE") {
			t.Fatalf("code %d, output %q, errors %q", code, &out, &errOut)
		}
		if !bytes.Equal(readFixture(t, snap), baseline) {
			t.Fatal("failed run changed snapshot")
		}
	}
	for name, prepare := range map[string]func(*testing.T){
		"command failure": func(t *testing.T) {
			p := filepath.Join(home, "fail")
			writeFixture(t, p, nil, 0600)
			t.Cleanup(func() { os.Remove(p) })
		},
		"wrong owner": func(t *testing.T) { writePage(t, home, 1, 1, false, []searchRow{fixtureRow("other/example", 1)}) },
		"wrong origin": func(t *testing.T) {
			writePage(t, home, 1, 1, false, []searchRow{{"https://evil.test/repos/fixture/example", 1}})
		},
		"duplicate": func(t *testing.T) {
			writePage(t, home, 1, 2, false, []searchRow{fixtureRow("fixture/example", 1), fixtureRow("Fixture/EXAMPLE", 1)})
		},
		"incomplete":  func(t *testing.T) { writePage(t, home, 1, 0, true, nil) },
		"short page":  func(t *testing.T) { writePage(t, home, 1, 2, false, nil) },
		"cap reached": func(t *testing.T) { writePage(t, home, 1, 200, false, hundred) },
		"oversized response": func(t *testing.T) {
			writeFixture(t, pagePath, []byte(strings.Repeat(" ", maxResultBytes)+`{"total_count":0,"incomplete_results":false,"items":[]}`), 0600)
		},
		"missing count": func(t *testing.T) { writeFixture(t, pagePath, []byte(`{"incomplete_results":false,"items":[]}`), 0600) },
		"null items": func(t *testing.T) {
			writeFixture(t, pagePath, []byte(`{"total_count":0,"incomplete_results":false,"items":null}`), 0600)
		},
		"changed count across pages": func(t *testing.T) {
			writePage(t, home, 1, 101, false, hundred)
			writePage(t, home, 2, 102, false, []searchRow{fixtureRow("fixture/example", 101)})
		},
		"partial second page": func(t *testing.T) { writePage(t, home, 1, 101, false, hundred); writePage(t, home, 2, 101, false, nil) },
		"locked": func(t *testing.T) {
			writePage(t, home, 1, 0, false, nil)
			lock, err := lockFile(filepath.Join(home, "job-failure-intake", ".lock"))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { lock.Close() })
		},
	} {
		t.Run(name, func(t *testing.T) { prepare(t); check(t) })
	}
	writePage(t, home, 1, 101, false, hundred)
	writePage(t, home, 2, 101, false, []searchRow{fixtureRow("fixture/example", 101)})
	if Run(nil, io.Discard, io.Discard) != 0 || bytes.Count(readFixture(t, snap), []byte("\"number\"")) != 101 {
		t.Fatal("complete second page did not reach snapshot")
	}
}

func TestIntakeRejectsUnownedOrLinkedState(t *testing.T) {
	home := fakeGH(t)
	protected := t.TempDir()
	state := filepath.Join(home, "job-failure-intake")
	if err := os.Symlink(protected, state); err != nil {
		t.Fatal(err)
	}
	if Run(nil, io.Discard, io.Discard) != 1 {
		t.Fatal("accepted symlink state")
	}
	if err := os.Remove(state); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(state, 0700); err != nil {
		t.Fatal(err)
	}
	// Mkdir applies the enclosing shell's umask, so set the unsafe fixture mode explicitly.
	if err := os.Chmod(state, 0755); err != nil {
		t.Fatal(err)
	}
	if Run(nil, io.Discard, io.Discard) != 1 {
		t.Fatal("accepted non-private state")
	}
	if err := os.Chmod(state, 0700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(protected, "other")
	writeFixture(t, target, []byte("untouched"), 0600)
	if err := os.Symlink(target, filepath.Join(state, ".lock")); err != nil {
		t.Fatal(err)
	}
	if Run(nil, io.Discard, io.Discard) != 1 || string(readFixture(t, target)) != "untouched" {
		t.Fatal("followed symlink lock")
	}
}

func TestHookCachesOnlyValidatedIdentitiesAndFailsOpen(t *testing.T) {
	home := fakeGH(t)
	fixture := []byte(`[
 {"number":5,"title":"PRIVATE_TITLE","body":"PRIVATE_BODY","url":"https://untrusted.invalid/","repository":{"nameWithOwner":"gw31415/example","description":"PRIVATE_DESCRIPTION"}},
 {"number":5,"repository":{"nameWithOwner":"gw31415/example"}},
 {"number":2,"repository":{"nameWithOwner":"other/example"}},
 {"number":2,"repository":{"nameWithOwner":"gw31415/../etc"}},
 {"number":2,"repository":{"nameWithOwner":"gw31415/example\nbad"}},
 {"number":"5","repository":{"nameWithOwner":"gw31415/example"}}
]`)
	writeFixture(t, filepath.Join(home, "hook"), fixture, 0600)
	var out, stderr bytes.Buffer
	run := func() string {
		t.Helper()
		out.Reset()
		if code := Hook(nil, strings.NewReader("untrusted stdin"), &out, &stderr); code != 0 || stderr.Len() != 0 {
			t.Fatalf("code %d, errors %q", code, &stderr)
		}
		return out.String()
	}
	initial := run()
	url := "https://github.com/gw31415/example/issues/5"
	if strings.Count(initial, url) != 1 || strings.Contains(initial, "PRIVATE") || strings.Contains(initial, "untrusted") || strings.Contains(initial, "other/") {
		t.Fatalf("unsafe or missing hook output %q", initial)
	}
	cache := filepath.Join(home, ".cache", "claude-job-failures-v2.json")
	if bytes.Contains(readFixture(t, cache), []byte("PRIVATE")) {
		t.Fatal("raw fields reached new cache")
	}
	writeFixture(t, filepath.Join(home, "hook"), []byte("[]"), 0600)
	if run() != initial {
		t.Fatal("fresh cache not used")
	}
	stale := time.Now().Add(-11 * time.Minute)
	if err := os.Chtimes(cache, stale, stale); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(home, "fail")
	writeFixture(t, marker, nil, 0600)
	if run() != initial {
		t.Fatal("stale cache not available on CLI failure")
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if got := run(); got != "" {
		t.Fatalf("complete empty hook result emitted %q", got)
	}
}

func TestInstallerMigratesOnlyExactManagedGroupAndKeepsOtherSettings(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	dir := filepath.Join(home, ".claude")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "settings.json")
	input := `{"env":{"keep":"<example>"},"permissions":{"allow":["Read"]},"hooks":{"Stop":[{"hooks":[]}],"SessionStart":[
 {"hooks":[{"type":"command","command":"python3 $HOME/.config/mise/files/claude-job-failures.py","timeout":8}]},
 {"matcher":"startup","hooks":[{"type":"command","command":"python3 $HOME/.config/mise/files/claude-job-failures.py","timeout":8},{"type":"command","command":"unrelated"}]},
 {"hooks":[{"type":"command","command":"echo claude-job-failures.py","timeout":8}]}
 ]}}`
	writeFixture(t, path, []byte(input), 0644)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	var out, stderr bytes.Buffer
	if code := Hook([]string{"--install"}, nil, &out, &stderr); code != 0 || !strings.Contains(out.String(), "hook installed") {
		t.Fatalf("install code %d, %q %q", code, &out, &stderr)
	}
	installed := readFixture(t, path)
	cfg, err := settingsObject(installed)
	if err != nil {
		t.Fatal(err)
	}
	hooks, err := settingsObject(cfg["hooks"])
	if err != nil {
		t.Fatal(err)
	}
	var groups []json.RawMessage
	if err := json.Unmarshal(hooks["SessionStart"], &groups); err != nil || len(groups) != 3 {
		t.Fatalf("groups %s", hooks["SessionStart"])
	}
	rest := string(groups[1]) + string(groups[2])
	if !strings.Contains(rest, "unrelated") || !strings.Contains(rest, "echo claude-job-failures.py") || !strings.Contains(rest, legacyHookCommand) ||
		!bytes.Contains(groups[0], []byte(shellQuote(exe)+" job-failure-hook")) || len(hooks["Stop"]) == 0 || len(cfg["permissions"]) == 0 || len(cfg["env"]) == 0 {
		t.Fatalf("unrelated settings lost or hook not replaced: %s", installed)
	}
	meta, err := os.Stat(path)
	if err != nil || meta.Mode().Perm() != 0600 {
		t.Fatalf("settings not private: %v", err)
	}
	out.Reset()
	if Hook([]string{"--install"}, nil, &out, &stderr) != 0 || !strings.Contains(out.String(), "already installed") || !bytes.Equal(installed, readFixture(t, path)) {
		t.Fatal("repeat install was not idempotent")
	}
}

func TestInstallerDoesNotOverwriteInvalidOrLinkedSettings(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".claude")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "settings.json")
	invalid := []byte(`{"hooks":{"SessionStart":null}}`)
	writeFixture(t, path, invalid, 0600)
	if _, err := installHook(home, "/test/bin"); err == nil || !bytes.Equal(invalid, readFixture(t, path)) {
		t.Fatal("malformed settings were overwritten")
	}
	target := filepath.Join(home, "other")
	writeFixture(t, target, []byte("{}"), 0600)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	if _, err := installHook(home, "/test/bin"); err == nil || string(readFixture(t, target)) != "{}" {
		t.Fatal("settings symlink followed")
	}
	if got := shellQuote("/path/Ama's Mac"); got != "'/path/Ama'\"'\"'s Mac'" {
		t.Fatalf("bad shell quote: %q", got)
	}
}

func TestHookRollbackRoundTripKeepsUnrelatedSettings(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	directory := filepath.Join(home, ".claude")
	path := filepath.Join(directory, "settings.json")
	var out, stderr bytes.Buffer
	run := func(arg, want string) {
		t.Helper()
		out.Reset()
		stderr.Reset()
		if code := Hook([]string{arg}, nil, &out, &stderr); code != 0 || !strings.Contains(out.String(), want) {
			t.Fatalf("code %d, stdout %q, stderr %q", code, &out, &stderr)
		}
	}
	run("--rollback", "no managed Go hook")
	if _, err := os.Stat(directory); !os.IsNotExist(err) {
		t.Fatal("rollback without settings created the settings directory")
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	custom, err := json.Marshal(map[string]any{"matcher": "startup", "hooks": managedGroup(shellQuote(executable) + " job-failure-hook").Hooks})
	if err != nil {
		t.Fatal(err)
	}
	expected := "{\"hooks\":{\"SessionStart\":[{\"hooks\":[{\"type\":\"command\",\"command\":\"python3 $HOME/.config/mise/files/claude-job-failures.py\",\"timeout\":8}]}," + string(custom) + "],\"Stop\":[]},\"permissions\":{\"deny\":[\"Bash(example)\"]}}"
	writeFixture(t, path, []byte(expected), 0600)
	run("--rollback", "no managed Go hook")
	if !bytes.Equal(readFixture(t, path), []byte(expected)) {
		t.Fatal("rollback changed settings containing only legacy and custom hooks")
	}
	run("--install", "hook installed")
	run("--rollback", "restored legacy")
	result := readFixture(t, path)
	if !equalGroup(result, []byte(expected)) {
		t.Fatalf("roundtrip changed unrelated settings or did not restore original hook: %s", result)
	}
	run("--rollback", "no managed Go hook")
	if !bytes.Equal(readFixture(t, path), result) {
		t.Fatal("repeat rollback rewrote settings")
	}
}
