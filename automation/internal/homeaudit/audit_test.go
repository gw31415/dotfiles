package homeaudit

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestInventory(t *testing.T) {
	home := t.TempDir()
	for _, name := range []string{".cache/build", ".cache/other", "work/job", "work/older", ".private", ".config/mount", "mounted/hidden"} {
		if err := os.MkdirAll(filepath.Join(home, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("work", filepath.Join(home, "alias")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(home)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	rules := map[string]rule{
		".cache":       {Kind: "container", Source: "scope"},
		".cache/build": {Kind: "disposable", Source: "known cache"},
		".private":     {Kind: "private", Source: "user"},
		"work":         {Kind: "container", Source: "scope"},
		".config":      {Kind: "container", Source: "scope"},
		"mounted":      {Kind: "container", Source: "scope"},
		"alias":        {Kind: "container", Source: "scope"},
	}
	rows, err := inventory(root, rules, []string{filepath.Join(home, ".config/mount"), filepath.Join(home, "mounted")}, []string{filepath.Join(home, "work/job/checkout/a")})
	if err != nil {
		t.Fatal(err)
	}
	want := []row{
		{".cache", "container", "scope", ""},
		{".cache/build", "disposable", "known cache", ""},
		{".cache/other", "unknown", "", ""},
		{".config", "container", "scope", "mount"},
		{".config/mount", "unknown", "", "mount"},
		{".private", "private", "user", ""},
		{"alias", "unknown", "", ""},
		{"mounted", "unknown", "", "mount"},
		{"work", "container", "scope", "open-process-path"},
		{"work/job", "unknown", "", "open-process-path"},
		{"work/older", "unknown", "", ""},
	}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %#v", rows)
	}
}

func TestReadMounts(t *testing.T) {
	table := "10 1 0:1 / /home/worker/mnt\\040space rw - fuse none rw\n" +
		"11 1 0:1 / /home/worker-other/mnt rw - fuse none rw\n"
	got, err := readMounts(strings.NewReader(table), "/home/worker")
	if err != nil || !reflect.DeepEqual(got, []string{"/home/worker/mnt space"}) {
		t.Fatalf("mounts = %q, %v", got, err)
	}
}

func TestPolicyRejectsAmbiguousPaths(t *testing.T) {
	file := filepath.Join(t.TempDir(), "policy.json")
	for _, paths := range []string{`["work","work"]`, `["../work"]`, `["/work"]`} {
		if err := os.WriteFile(file, []byte(`[{"kind":"declared","source":"source","paths":`+paths+`}]`), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := readPolicy(file); err == nil {
			t.Fatalf("accepted %s", paths)
		}
	}
}
