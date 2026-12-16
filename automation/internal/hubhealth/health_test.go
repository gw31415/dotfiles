//go:build linux

package hubhealth

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)

func TestProblems(t *testing.T) {
	cases := map[string]int{
		`{"checkedAt":"2026-12-16T11:55:00.000Z","ok":true,"problems":[]}`:                                                 0,
		`{"checkedAt":"2026-12-16T11:00:00.000Z","ok":true,"problems":[]}`:                                                 1,
		`{"checkedAt":"2026-12-16T11:55:00.000Z","ok":false,"problems":[{"key":"a","since":"x"},{"key":"b","since":"y"}]}`: 2,
		`{"checkedAt":"2026-12-16T11:55:00.000Z","ok":false,"problems":[]}`:                                                1,
		`{"checkedAt":"2026-12-16T11:55:00.000Z"}`:                                                                         1,
		`{"checkedAt":"x","ok":true}`:                                                                                      1,
		`not json`:                                                                                                         1,
	}
	for raw, want := range cases {
		if got := problems([]byte(raw), now); len(got) != want {
			t.Errorf("%s: %q", raw, got)
		}
	}
	if got := problems([]byte(`{"checkedAt":"2026-12-16T11:55:00.000Z","ok":false,"problems":[{"key":"k","since":"s","detail":"https://secret.example"}]}`), now); strings.Contains(strings.Join(got, ""), "secret") {
		t.Fatal("detail leaked", got)
	}
}

func TestNotify(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	t.Setenv("HOME", dir)
	script := `#!/bin/sh
if [ "$1" = api ]; then
  [ "$2 $3" = "--paginate --slurp" ] || exit 1
  set -- issue list
fi
echo "$2" >> "$HOME/calls"
case "$2" in
  list) [ "$RESULT" != fail ] || exit 1; echo "$RESULT" ;;
  create) echo https://example.org/issues/42 ;;
  view) [ "$7" = state,title,labels ] || exit 1
    printf '{"state":"%s","title":"%s","labels":[{"name":"job-failure"}]}\n' "${STATE:-OPEN}" "$TITLE" ;;
  comment|close) echo ok ;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TITLE", title)
	statePath := filepath.Join(dir, "state.json")
	good := []byte(`{"checkedAt":"2026-12-16T11:55:00.000Z","ok":true,"problems":[]}`)
	bad := []byte(`{"checkedAt":"2026-12-16T11:55:00.000Z","ok":false,"problems":[{"key":"a","since":"x"}]}`)
	worse := []byte(`{"checkedAt":"2026-12-16T11:55:00.000Z","ok":false,"problems":[{"key":"a","since":"x"},{"key":"b","since":"y"}]}`)
	check := func(raw []byte, code int, calls string) {
		t.Helper()
		got := notify(statePath, raw, now, io.Discard, io.Discard)
		b, _ := os.ReadFile(filepath.Join(dir, "calls"))
		if got != code || string(b) != calls {
			t.Fatalf("%d %q", got, b)
		}
		os.WriteFile(filepath.Join(dir, "calls"), nil, 0600)
	}
	for _, r := range []string{"fail", "[", "null", "[]", "[null]"} {
		t.Setenv("RESULT", r)
		check(bad, 1, "list\n")
	}
	t.Setenv("RESULT", "[[]]")
	check(good, 0, "list\n")
	check(good, 0, "")
	// 1 回読めないだけでは知らせない。2 回目で開く。
	check(nil, 0, "")
	check(nil, 1, "list\ncreate\n")
	check(nil, 1, "view\n")
	// 読めたら回数は戻り、問題が変われば 1 度だけコメントする。
	check(bad, 1, "view\ncomment\n")
	check(bad, 1, "view\n")
	check(worse, 1, "view\ncomment\n")
	check(good, 0, "view\nclose\n")
	check(good, 0, "")
	// 手で閉じられたイシューは忘れて、新しく開く。
	check(bad, 1, "list\ncreate\n")
	t.Setenv("STATE", "CLOSED")
	check(bad, 1, "view\nlist\ncreate\n")
	t.Setenv("STATE", "OPEN")
	t.Setenv("RESULT", `[[{"number":7,"title":"`+title+`"}]]`)
	os.Remove(statePath)
	check(bad, 1, "list\ncomment\n")
	check(good, 0, "view\nclose\n")
}
