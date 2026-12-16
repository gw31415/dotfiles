package statefile

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWriteJSONUsesPrivateFileMode(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "state.json")
	if err := WriteJSON(path, "initial"); err != nil {
		t.Fatal(err)
	}
	assertPrivate := func() {
		t.Helper()
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if got := info.Mode().Perm(); got != 0600 {
			t.Fatalf("state file mode = %04o; want 0600", got)
		}
	}
	assertPrivate()
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if err := WriteJSON(path, "replacement"); err != nil {
		t.Fatal(err)
	}
	assertPrivate()
}

func TestWriteJSONReplacesWholeFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	previous := strings.Repeat("old", 2048)
	if err := WriteJSON(path, previous); err != nil {
		t.Fatal(err)
	}
	reader, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	if err := WriteJSON(path, "new"); err != nil {
		t.Fatal(err)
	}
	// A reader that opened the state before replacement must still see the old snapshot.
	old, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if string(old) != "\""+previous+"\"" {
		t.Fatal("reader's original snapshot was modified")
	}
	current, err := os.ReadFile(path)
	if err != nil || string(current) != "\"new\"" {
		t.Fatalf("new snapshot = %q, %v", current, err)
	}
}
