package skillcatalog

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const (
	manifestFixture = `{"name":"dotfiles","plugins":[{"name":"dev","source":"./claude/plugins/dev"},{"name":"mekiki","source":{"source":"github","repo":"example/mekiki"}},{"name":"one","source":{"source":"git-subdir","url":"https://github.com/example/many.git","path":"skills/one"}}]}`
	skillDir        = "claude/plugins/dev/skills/fixture"
	skillPath       = skillDir + "/SKILL.md"
	skillFixture    = "---\nname: fixture\ndescription: Reliable fixture\n---\n[reference](reference.md)\n"
)

type fixture struct {
	t          *testing.T
	home, root string
}

func newFixture(t *testing.T, permanent bool) fixture {
	t.Helper()
	tmp, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	f := fixture{t: t, home: filepath.Join(tmp, "test user's home")}
	f.root = filepath.Join(f.home, "checkout")
	if permanent {
		f.root = filepath.Join(f.home, ".config", "mise")
	}
	t.Setenv("HOME", f.home)
	f.write(marketplace, manifestFixture)
	f.write("claude/plugins/dev/.claude-plugin/plugin.json", `{"name":"dev"}`)
	f.write(skillPath, skillFixture)
	f.write(skillDir+"/reference.md", "reference")
	f.write(".gitignore", "ignored\n")
	f.git("init", "-q")
	f.git("config", "core.hooksPath", "/dev/null")
	f.git("add", ".")
	f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
	return f
}

func (f fixture) write(path, data string) {
	f.t.Helper()
	path = filepath.Join(f.root, path)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		f.t.Fatal(err)
	}
}

func (f fixture) git(args ...string) string {
	f.t.Helper()
	cmd := exec.Command("/usr/bin/git", args...)
	cmd.Dir = f.root
	data, err := cmd.CombinedOutput()
	if err != nil {
		f.t.Fatalf("git %q: %s %v", args, data, err)
	}
	return strings.TrimSpace(string(data))
}

func (f fixture) cli(ok bool, args ...string) string {
	f.t.Helper()
	var stdout, stderr strings.Builder
	code := Run(append([]string{"--root", f.root}, args...), strings.NewReader("ignored"), &stdout, &stderr)
	if (code == 0) != ok {
		f.t.Fatalf("skills %v: code %d, stderr %s", args, code, stderr.String())
	}
	return stdout.String()
}

func (f fixture) link() string { return filepath.Join(f.home, ".agents", "skills", "fixture") }

func absent(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("unexpected path %q: %v", path, err)
	}
}

func TestCatalogueIsOfflineAndProjectionExplicit(t *testing.T) {
	f := newFixture(t, true)
	want := "offline: remote versions and client refresh unknown\nexternal mekiki\nexternal one\ndev:fixture " + skillDir + "\nskills:check: 1 local skills\n"
	if got := f.cli(true); got != want {
		t.Fatalf("catalogue = %q", got)
	}
	if got := f.cli(true, "claude", "dev"); !strings.Contains(got, `'"'"'`) || !strings.HasPrefix(got, "claude --plugin-dir '") {
		t.Fatalf("unsafe shell suggestion: %q", got)
	}
	f.cli(false, "claude", "mekiki")
	f.cli(false, "codex", "../fixture", "--apply")
	f.cli(true, "codex", "fixture")
	absent(t, filepath.Dir(f.link()))
	f.cli(true, "codex", "fixture", "--apply")
	if p, err := os.Readlink(f.link()); p != filepath.Join(f.root, skillDir) || err != nil {
		t.Fatalf("link = %q %v", p, err)
	}
	if got := f.cli(true, "codex", "fixture", "--apply"); !strings.HasPrefix(got, "ok ") {
		t.Fatal(got)
	}
	absent(t, filepath.Join(f.home, ".claude"))
}

func TestReviewedUsesExactGitBytesAndRejectsUnmanagedFiles(t *testing.T) {
	f := newFixture(t, true)
	head := f.git("rev-parse", "HEAD")
	shim := filepath.Join(f.home, "shims")
	if err := os.Mkdir(shim, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shim, "git"), []byte("#!/bin/sh\nexit 99\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", shim)
	t.Setenv("GIT_DIR", filepath.Join(f.home, "some-other-repo"))
	f.cli(true, "--revision", head)
	f.cli(false, "--revision", "HEAD")
	f.cli(false, "--revision", "")
	f.write(skillDir+"/ignored", "do not project ignored local content")
	f.cli(false, "--revision", head)
	f.cli(false, "codex", "fixture", "--apply")
	absent(t, filepath.Dir(f.link()))
	if err := os.Remove(filepath.Join(f.root, skillDir, "ignored")); err != nil {
		t.Fatal(err)
	}
	f.write(skillDir+"/reference.md", "valid path but changed bytes")
	f.cli(false, "claude", "dev")
	f.cli(false, "codex", "fixture")
	f.cli(true)
}

func TestProjectionNeverOverwritesOrFollowsDestination(t *testing.T) {
	f := newFixture(t, false)
	f.cli(false, "codex", "fixture", "--apply")
	absent(t, filepath.Dir(f.link()))
	f = newFixture(t, true)
	dest := filepath.Dir(f.link())
	if err := os.MkdirAll(dest, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("unmanaged", f.link()); err != nil {
		t.Fatal(err)
	}
	f.cli(false, "codex", "fixture", "--apply")
	if target, err := os.Readlink(f.link()); err != nil || target != "unmanaged" {
		t.Fatalf("unmanaged link modified: %q %v", target, err)
	}
	if err := os.Remove(f.link()); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(dest); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(f.home, dest); err != nil {
		t.Fatal(err)
	}
	f.cli(false, "codex", "fixture", "--apply")
	absent(t, filepath.Join(f.home, "fixture"))
}

func TestMalformedOrEscapedSourceRefused(t *testing.T) {
	f := newFixture(t, true)
	for _, v := range []string{"実行場所: oci", `"unfinished`, "abc # comment", "[x", "null"} {
		f.write(skillPath, strings.Replace(skillFixture, "Reliable fixture", v, 1))
		f.cli(false)
	}
	for _, v := range []string{"missing.md", "../fixture/reference.md", "%2e%2e/fixture/reference.md", "%2Fetc/passwd", "/etc/passwd"} {
		f.write(skillPath, skillFixture+"\n[required]("+v+")\n")
		f.cli(false)
	}
	outside := filepath.Join(f.home, "external")
	if err := os.Mkdir(outside, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "file.md"), []byte("hidden"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(f.root, skillDir, "linked")); err != nil {
		t.Fatal(err)
	}
	f.write(skillPath, skillFixture+"\n[required](linked/file.md)\n")
	f.cli(false)
	f.write(skillPath, skillFixture+"\n[external](https://example.invalid/path)\n[heading](#heading)\nExample: "+string(rune(96))+"[literal](not-a-file.md)"+string(rune(96))+"\n~~~md\n[literal](also-not-a-file.md)\n~~~\n")
	f.cli(true)
	f.write(marketplace, `{"plugins":[],"Plugins":[]}`)
	f.cli(false)
	f.write(marketplace, `{"plugins":[{"name":"dev","source":"./claude/plugins/dev"},{"name":"dev","source":"./claude/plugins/dev"}]}`)
	f.cli(false)
}

func TestInputNeverExecuted(t *testing.T) {
	f := newFixture(t, true)
	f.write(skillPath, skillFixture+"\n"+strings.Repeat(string(rune(96)), 3)+"sh\ntouch /nonexistent-do-not-run\n"+strings.Repeat(string(rune(96)), 3)+"\n")
	if code := Run([]string{"--root", f.root}, strings.NewReader("exit 99"), io.Discard, io.Discard); code != 0 {
		t.Fatal(code)
	}
}
