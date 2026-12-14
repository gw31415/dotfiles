package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestReapedOutputStaysPrivateOnLocalHost(t *testing.T) {
	d := t.TempDir()
	t.Setenv("XDG_STATE_HOME", d)
	t.Setenv("TMPDIR", filepath.Join(d, "does-not-exist"))
	r := relay{localRex: "oci"}
	path := r.resultPath("oci", "../tests", "__relay_exit_11223344")
	expect := filepath.Join(d, "tailnet-relay", "results", "rex_exec-_tests-11223344.log")
	if path != expect || path == r.resultPath("oci", "../tests", "__relay_exit_aabbccdd") {
		t.Fatal(path)
	}
	for _, server := range []string{"mac", "oci-other", "OCI", ""} {
		if p := r.resultPath(server, "tests", "__relay_exit_12345678"); p != "/tmp/rex_exec-tests.log" {
			t.Fatal(p)
		}
	}
	if err := r.saveOnHost(context.Background(), "oci", path, "test\n[exit 0]"); err != nil {
		t.Fatal(err)
	}
	out, err := os.ReadFile(path)
	if err != nil || string(out) != "test\n[exit 0]\n" {
		t.Fatalf("read: %q %v", out, err)
	}
	for p, mode := range map[string]os.FileMode{path: 0600, filepath.Dir(path): 0700} {
		info, err := os.Stat(p)
		if err != nil || info.Mode().Perm() != mode {
			t.Fatalf("mode: %v %v", info, err)
		}
	}
	link := filepath.Join(filepath.Dir(path), "next.log")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if err := saveLocalResult(link, "next"); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != string(out) {
		t.Fatal("リンク先の変更", err)
	}
	bad := filepath.Join(filepath.Dir(filepath.Dir(path)), "link")
	if err := os.Symlink(filepath.Dir(path), bad); err != nil {
		t.Fatal(err)
	}
	if err := saveLocalResult(filepath.Join(bad, "bad.log"), "bad"); err == nil {
		t.Fatal("保存先リンクを拒否しなかった")
	}
	if err := os.Chmod(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := saveLocalResult(path, "bad"); err == nil {
		t.Fatal("共有ディレクトリで保存に成功した")
	}
}

func TestRejectSymlinkAboveResults(t *testing.T) {
	dir := t.TempDir()
	target := t.TempDir()
	if err := os.Symlink(target, filepath.Join(dir, "tailnet-relay")); err != nil {
		t.Fatal(err)
	}
	if err := saveLocalResult(filepath.Join(dir, "tailnet-relay", "results", "example.log"), "test"); err == nil {
		t.Fatal("中間リンクを拒否しなかった")
	}
	if _, err := os.Lstat(filepath.Join(target, "results")); !os.IsNotExist(err) {
		t.Fatal("リンク先に書き込んだ")
	}
}
