package researchdispatch

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestPinnedClaimReadsPrivateRecordWithoutExecuting(t *testing.T) {
	root := t.TempDir()
	for _, key := range overrides {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", root)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	git := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"}, args...)...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return strings.TrimRight(string(out), "\n")
	}
	write := func(dir, path, text string) {
		t.Helper()
		p := filepath.Join(dir, path)
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	code, coord := filepath.Join(root, "code tree"), filepath.Join(root, "private claims")
	if err := os.Mkdir(code, 0700); err != nil {
		t.Fatal(err)
	}
	git(code, "init", "-q", "-b", "assigned")
	write(code, skill+"/SKILL.md", "name: research-before-implementation\n")
	write(code, skill+"/references/record.md", "required reference\n")
	git(code, "add", "-A")
	git(code, "commit", "-qm", "base")
	base := git(code, "rev-parse", "HEAD")
	git(code, "worktree", "add", "-qb", "coordinator", coord)
	common := "schema = 1\nid = demo\nbase = " + base + "\nskills_path = " + skill + "\nskills_base = " + base + "\n"
	write(coord, "claims/demo.md", common+"state = claimed\nbranch = assigned\nresearch = ready\nresearch_record = claims/demo.research.md\n")
	write(coord, "claims/demo.research.md", common+"recorded_at = 2026-12-14T12:00:00Z\n\nNever-disclose-fixture $(exit 99)\n")
	git(coord, "add", "-A")
	git(coord, "commit", "-qm", "private claim")
	pin := git(coord, "rev-parse", "HEAD")
	args := []string{"implement", code, pin, "demo", coord}
	var out, err bytes.Buffer
	if n := Run(args, nil, &out, &err); n != 0 || !strings.Contains(out.String(), "research-record: "+pin+":claims/demo.research.md") ||
		strings.Contains(out.String(), "Never-disclose-fixture") || err.Len() != 0 {
		t.Fatalf("code=%d stdout=%q stderr=%q", n, &out, &err)
	}
	if status := git(code, "status", "--porcelain"); status != "" {
		t.Fatalf("check dirtied assigned checkout: %v", status)
	}
	write(code, "untracked", "dirty\n")
	out.Reset()
	if n := Run(args, nil, &out, &err); n != 2 || out.Len() != 0 || !strings.Contains(err.String(), "assigned worktree must be clean") {
		t.Fatalf("code=%d stdout=%q stderr=%q", n, &out, &err)
	}
}

func TestGitEnvironment(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	for _, key := range []string{"LC_ALL", "GIT_OPTIONAL_LOCKS", "GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL", "GIT_EXAMPLE", "OTHER_TEST"} {
		t.Setenv(key, "inherited")
	}
	const probe = `#!/bin/sh
printf '%s\n' "${LC_ALL-unset}" "${GIT_OPTIONAL_LOCKS-unset}" "${GIT_NO_LAZY_FETCH-unset}" "${GIT_ALLOW_PROTOCOL-unset}" "${GIT_EXAMPLE-unset}" "${OTHER_TEST-unset}" "$@"
`
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(probe), 0700); err != nil {
		t.Fatal(err)
	}
	got, err := (checkout{dir: "repo dir"}).command("status").Output()
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Join([]string{"C", "0", "1", "", "inherited", "inherited", "--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", "-C", "repo dir", "status"}, "\n")
	if strings.TrimSuffix(string(got), "\n") != want {
		t.Fatalf("git environment and arguments: %q, want %q", got, want)
	}
}
