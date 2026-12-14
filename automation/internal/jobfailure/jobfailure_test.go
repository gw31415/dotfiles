package jobfailure

import (
	"bytes"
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
	t.Setenv("GH_HOST", "untrusted.invalid")
	script := `#!/bin/sh
set -eu
test "$GH_HOST" = github.com
test "$GH_PROMPT_DISABLED" = 1
if test -e "$FIXTURES/fail"; then
  echo PRIVATE_GITHUB_ERROR >&2
  exit 1
fi
test "$*" = "search issues --owner gw31415 --label job-failure --state open --limit 20 --json number,repository"
exec /bin/cat "$FIXTURES/hook"
`
	writeFixture(t, filepath.Join(home, "gh"), []byte(script), 0700)
	return home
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
	cache := filepath.Join(home, ".cache", "claude-job-failures.json")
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

