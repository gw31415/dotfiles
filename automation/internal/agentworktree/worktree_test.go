package agentworktree

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fixture struct {
	t                *testing.T
	root, repo, base string
}

func newFixture(t *testing.T) fixture {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	f := fixture{t: t, root: filepath.Join(dir, "private"), repo: filepath.Join(dir, "repo")}
	if err := os.Mkdir(f.root, 0700); err != nil {
		t.Fatal(err)
	}
	f.git(dir, "init", "-q", "-b", "main", f.repo)
	f.git(f.repo, "config", "user.name", "Fixture")
	f.git(f.repo, "config", "user.email", "fixture@example.invalid")
	f.git(f.repo, "config", "commit.gpgsign", "false")
	f.git(f.repo, "config", "core.hooksPath", "/dev/null")
	f.write(f.repo, "tracked", "base")
	f.write(f.repo, ".gitignore", "ignored\n")
	f.git(f.repo, "add", ".")
	f.git(f.repo, "commit", "-qm", "base")
	f.base = f.git(f.repo, "rev-parse", "HEAD")
	return f
}

func (f fixture) write(dir, name, data string) {
	f.t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
		f.t.Fatal(err)
	}
}

func (f fixture) git(dir string, args ...string) string {
	f.t.Helper()
	out, err := git(dir, args...)
	if err != nil {
		f.t.Fatalf("git %q: %v", args, err)
	}
	return out
}

func (f fixture) cli(action, id, ref string, ok bool) string {
	f.t.Helper()
	var out, errout strings.Builder
	code := Run([]string{action, f.repo, f.root, id, ref}, &out, &errout)
	if (code == 0) != ok {
		f.t.Fatalf("%s %s: status %d: %s %s", action, id, code, out.String(), errout.String())
	}
	if !ok {
		if out.Len() != 0 {
			f.t.Fatal("refused command wrote success data")
		}
		return errout.String()
	}
	var row map[string]string
	if err := json.Unmarshal([]byte(out.String()), &row); err != nil || len(row) != 3 ||
		row["action"] != action || row["job"] != id || row["path"] != filepath.Join(f.root, id) {
		f.t.Fatalf("invalid output: %s", out.String())
	}
	return row["path"]
}

func (f fixture) checkFile(dir, name, want string) {
	f.t.Helper()
	if raw, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(raw) != want {
		f.t.Fatalf("unexpected fixture file %s: %q %v", name, raw, err)
	}
}

func TestRetainsChangesUntilIncludedInMain(t *testing.T) {
	f := newFixture(t)
	one := f.cli("create", "job-a", f.base, true)
	two := f.cli("create", "job-b", f.base, true)
	if f.git(one, "rev-parse", "HEAD") != f.base || f.git(two, "rev-parse", "--abbrev-ref", "HEAD") != "HEAD" {
		t.Fatal("worktree is not at detached base")
	}
	f.write(one, "tracked", "changed")
	f.checkFile(f.repo, "tracked", "base")
	f.checkFile(two, "tracked", "base")
	f.cli("finish", "job-a", "refs/heads/main", false)
	f.checkFile(one, "tracked", "changed")
	f.git(one, "commit", "-qam", "change")
	f.cli("finish", "job-a", "refs/heads/main", false)
	f.git(f.repo, "merge", "--ff-only", f.git(one, "rev-parse", "HEAD"))
	f.cli("finish", "job-a", "refs/heads/main", true)
	for _, path := range []string{one, one + ".json"} {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Fatalf("path %q remains: %v", path, err)
		}
	}
	f.checkFile(two, "tracked", "base")
}

func TestRefusesDuplicateUnsafeOrForeign(t *testing.T) {
	f := newFixture(t)
	f.cli("create", "../../escape", f.base, false)
	f.cli("create", "by-branch", "main", false)
	one := f.cli("create", "job-a", f.base, true)
	f.cli("create", "job-a", f.base, false)
	f.write(one, "ignored", "preserve")
	f.cli("finish", "job-a", "refs/heads/main", false)
	f.checkFile(one, "ignored", "preserve")
	foreign := filepath.Join(f.root, "foreign")
	f.git(f.repo, "worktree", "add", "--detach", foreign, f.base)
	f.cli("finish", "foreign", "refs/heads/main", false)
	f.checkFile(foreign, "tracked", "base")

	// A copied receipt can't transfer ownership to another linked Git directory.
	raw, err := os.ReadFile(one + ".json")
	if err != nil {
		t.Fatal(err)
	}
	f.write(f.root, "foreign.json", string(raw))
	f.cli("finish", "foreign", "refs/heads/main", false)
	f.checkFile(foreign, "tracked", "base")

	t.Setenv("GIT_DIR", filepath.Join(f.repo, ".git"))
	t.Setenv("GIT_WORK_TREE", f.repo)
	f.cli("finish", "job-a", "refs/heads/main", false)
	f.checkFile(one, "ignored", "preserve")
}

func TestGitEnvironment(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	for _, key := range []string{"GIT_DIR", "GIT_EXAMPLE", "GH_HOST", "OTHER_TEST"} {
		t.Setenv(key, "inherited")
	}
	const probe = `#!/bin/sh
printf '%s\n' "${GIT_DIR-unset}" "${GIT_EXAMPLE-unset}" "${GH_HOST-unset}" "${OTHER_TEST-unset}" "$@"
`
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(probe), 0700); err != nil {
		t.Fatal(err)
	}
	got, err := git("repo dir", "status")
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Join([]string{"unset", "unset", "inherited", "inherited", "-C", "repo dir", "status"}, "\n")
	if strings.TrimSuffix(string(got), "\n") != want {
		t.Fatalf("git environment and arguments: %q, want %q", got, want)
	}
}
