//go:build linux

package disktidy

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestUsageAndTemp(t *testing.T) {
	use, avail, err := usage("/")
	if err != nil || use < 0 || use > 100 || avail == 0 {
		t.Fatalf("usage %d %d %v", use, avail, err)
	}
	dir := t.TempDir()
	old, fresh, other := filepath.Join(dir, "tmp-old"), filepath.Join(dir, "tmp-new"), filepath.Join(dir, "keep")
	for _, d := range []string{old, fresh, other} {
		os.Mkdir(d, 0700)
	}
	past := time.Now().Add(-48 * time.Hour)
	os.Chtimes(old, past, past)
	os.Chtimes(other, past, past)
	removeOldTemp(dir, 24*time.Hour)
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatal("old temp kept")
	}
	for _, d := range []string{fresh, other} {
		if _, err := os.Stat(d); err != nil {
			t.Fatal("removed", d)
		}
	}
}

func TestSkipLinkedCache(t *testing.T) {
	dir := t.TempDir()
	link := filepath.Join(t.TempDir(), "pkg")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	old := filepath.Join(dir, "tmp-old")
	if err := os.Mkdir(old, 0700); err != nil {
		t.Fatal(err)
	}
	removeOldTemp(link, -time.Hour)
	if _, err := os.Stat(old); err != nil {
		t.Fatal(err)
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
    printf '{"state":"%s","title":"%s","labels":[{"name":"%s"}]}\n' "${STATE:-OPEN}" "$TITLE" "$LABEL" ;;
  close) echo closed ;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TITLE", title)
	t.Setenv("LABEL", "job-failure")
	statePath := filepath.Join(dir, "state.json")
	check := func(use, code int, calls string) {
		t.Helper()
		got := notify(statePath, use, 0, 90, io.Discard, io.Discard)
		b, err := os.ReadFile(filepath.Join(dir, "calls"))
		if err != nil || got != code || string(b) != calls {
			t.Fatalf("%d %q %v", got, b, err)
		}
		if err := os.Truncate(filepath.Join(dir, "calls"), 0); err != nil {
			t.Fatal(err)
		}
	}
	for _, bad := range []string{"fail", "[", "null", "[]", "[null]"} {
		t.Setenv("RESULT", bad)
		check(95, 1, "list\n")
	}
	t.Setenv("RESULT", "[[]]")
	check(40, 0, "list\n")
	check(40, 0, "")
	check(95, 1, "list\ncreate\n")
	check(95, 1, "view\n")
	check(40, 0, "view\nclose\n")
	check(40, 0, "")
	for _, key := range []string{"TITLE", "LABEL"} {
		check(95, 1, "list\ncreate\n")
		old := os.Getenv(key)
		t.Setenv(key, "別件")
		check(40, 0, "view\nlist\n")
		t.Setenv(key, old)
	}
	var first strings.Builder
	for i := 1; i <= 100; i++ {
		fmt.Fprintf(&first, `{"number":%d,"title":"ほかの失敗"},`, i)
	}
	t.Setenv("RESULT", `[[`+strings.TrimSuffix(first.String(), ",")+`],[{"number":101,"title":"`+title+`"}]]`)
	check(95, 1, "list\n")
	t.Setenv("STATE", "CLOSED")
	check(95, 1, "view\nlist\n")
	check(40, 0, "view\nlist\nclose\n")
}
