//go:build linux

package disktidy

import (
	"os"
	"path/filepath"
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
