package paths

import (
	"path/filepath"
	"testing"
)

func TestHome(t *testing.T) {
	absolute := t.TempDir()
	for _, tc := range []struct {
		name, home string
		wantError  bool
	}{
		{name: "absolute", home: absolute},
		{name: "relative", home: "relative/home", wantError: true},
		{name: "unset", wantError: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("HOME", tc.home)
			got, err := Home()
			if got != tc.home || (err != nil) != tc.wantError {
				t.Fatalf("Home() = %q, %v; want %q, error=%t", got, err, tc.home, tc.wantError)
			}
		})
	}
}

func TestDirectoriesStayUnderHomeWithXDGOverrides(t *testing.T) {
	home, elsewhere := t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_STATE_HOME", filepath.Join(elsewhere, "state"))
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(elsewhere, "config"))
	for _, tc := range []struct {
		name string
		dir  func(string) (string, error)
		want string
	}{
		{name: "state", dir: StateDir, want: filepath.Join(home, ".local", "state", "tool", "files")},
		{name: "config", dir: ConfigDir, want: filepath.Join(home, ".config", "tool", "files")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := tc.dir("tool/files")
			if got != tc.want || err != nil {
				t.Fatalf("directory = %q, %v; want %q", got, err, tc.want)
			}
		})
	}
}

func TestDirectoriesReportInvalidHome(t *testing.T) {
	t.Setenv("HOME", "relative/home")
	if _, err := StateDir("tool"); err == nil {
		t.Fatal("StateDir accepted a relative HOME")
	}
	if _, err := ConfigDir("tool"); err == nil {
		t.Fatal("ConfigDir accepted a relative HOME")
	}
}
