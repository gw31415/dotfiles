// Package researchdispatch checks an integrator-pinned local claim without dispatching an agent.
package researchdispatch

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gw31415/dotfiles/automation/internal/gitcmd"
)

const skill = "claude/plugins/dev/skills/research-before-implementation"

var claimID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
var commitID = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64})$`)
var fieldLine = regexp.MustCompile(`^([a-z_]+) = ([^[:space:]].*)$`)
var hiddenIndex = regexp.MustCompile(`(?m)^[a-zS] `)
var gitlinkIndex = regexp.MustCompile(`(?m)^. 160000 `)
var gitlinkTree = regexp.MustCompile(`(?m)^160000 commit `)
var stampPattern = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$`)

var overrides = []string{
	"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE", "GIT_CONFIG", "GIT_ATTR_SOURCE",
}

type checkout struct{ dir string }

func (c checkout) command(args ...string) *exec.Cmd {
	prefix := []string{"--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", "-C", c.dir}
	env := gitcmd.Environment{Set: []string{"LC_ALL=C", "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL="}}
	return env.Command(append(prefix, args...)...)
}

func (c checkout) read(args ...string) (string, error) {
	out, err := c.command(args...).Output()
	return strings.TrimRight(string(out), "\n"), err
}

func (c checkout) rootOK() bool {
	if c.dir == "" {
		return false
	}
	root, err := c.read("rev-parse", "--show-toplevel")
	if err != nil {
		return false
	}
	absolute, err := filepath.Abs(c.dir)
	if err != nil {
		return false
	}
	absolute, err = filepath.EvalSymlinks(absolute)
	return err == nil && root == absolute
}

func (c checkout) exactCommit(id string) bool {
	if !commitID.MatchString(id) {
		return false
	}
	resolved, err := c.read("rev-parse", "--verify", "--end-of-options", id+"^{commit}")
	return err == nil && resolved == id
}

func (c checkout) readBlob(ref, path string) (string, bool) {
	entry, err := c.read("ls-tree", "--full-tree", ref, "--", path)
	if err != nil || !strings.HasPrefix(entry, "100644 blob ") {
		return "", false
	}
	sizeRaw, err := c.read("cat-file", "-s", ref+":"+path)
	if err != nil {
		return "", false
	}
	size, err := strconv.Atoi(sizeRaw)
	if err != nil || size <= 0 || size > 65536 {
		return "", false
	}
	data, err := c.command("cat-file", "blob", ref+":"+path).Output()
	if err != nil || len(data) != size || bytes.IndexByte(data, 0) >= 0 {
		return "", false
	}
	return strings.TrimRight(string(data), "\n"), true
}

func header(text string) map[string]string {
	result := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		if line == "" {
			break
		}
		m := fieldLine.FindStringSubmatch(line)
		if len(m) == 0 {
			return nil
		}
		if _, ok := result[m[1]]; ok {
			return nil
		}
		result[m[1]] = m[2]
	}
	return result
}

func asciiSpace(r rune) bool {
	return strings.ContainsRune(" \t\n\r\v\f", r)
}

func (c checkout) inspect(base string) string {
	flags, err := c.read("ls-files", "-v", "--stage")
	switch {
	case err != nil:
		return "could not inspect index"
	case hiddenIndex.MatchString(flags):
		return "index hides tracked paths"
	case gitlinkIndex.MatchString(flags):
		return "submodule worktrees are not supported"
	}
	// The status call intentionally suppresses submodule checks; check the committed tree first.
	tree, err := c.read("ls-tree", "-r", "--full-tree", base)
	if err != nil {
		return "could not inspect the base tree"
	}
	if gitlinkTree.MatchString(tree) {
		return "submodule worktrees are not supported"
	}
	// Git status can invoke a configured clean/process filter, which must not run here.
	_, err = c.read("config", "--get-regexp", `^filter\..*\.(clean|process)$`)
	if err == nil {
		paths, err := c.read("-c", "core.quotePath=true", "ls-files")
		if err != nil {
			return "could not list tracked paths"
		}
		if paths != "" {
			cmd := c.command("check-attr", "--all", "--stdin")
			cmd.Stdin = strings.NewReader(paths + "\n")
			attrs, err := cmd.Output()
			if err != nil {
				return "could not inspect worktree attributes"
			}
			if bytes.Contains(attrs, []byte(": filter: ")) {
				return "tracked paths use a Git filter"
			}
		}
	} else if e, ok := err.(*exec.ExitError); !ok || e.ExitCode() != 1 {
		return "could not inspect Git filter configuration"
	}
	status, err := c.read("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=all")
	if err != nil {
		return "could not inspect worktree"
	}
	if status != "" {
		return "assigned worktree must be clean"
	}
	return ""
}

func mismatch(h map[string]string, pairs ...string) string {
	for i := 0; i < len(pairs); i += 2 {
		if h[pairs[i]] != pairs[i+1] {
			return "missing or mismatched " + pairs[i]
		}
	}
	return ""
}

func Run(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	if problem := run(args, stdout); problem != "" {
		fmt.Fprintln(stderr, "research-dispatch: "+problem)
		return 2
	}
	return 0
}

func run(args []string, stdout io.Writer) string {
	if len(args) != 4 && len(args) != 5 {
		return "usage: dotops research-dispatch research|implement WORKTREE CLAIM_SHA CLAIM_ID [COORDINATOR]"
	}
	phase, worktree, claimSHA, id := args[0], checkout{args[1]}, args[2], args[3]
	coordinator := worktree
	if len(args) == 5 {
		coordinator = checkout{args[4]}
	}
	if phase != "research" && phase != "implement" {
		return "unknown phase"
	}
	if !claimID.MatchString(id) {
		return "invalid claim id"
	}
	for _, name := range overrides {
		if os.Getenv(name) != "" {
			return "Git repository overrides do not identify the assigned worktree"
		}
	}
	if !worktree.rootOK() {
		return "WORKTREE must identify a checkout root"
	}
	if !coordinator.rootOK() {
		return "COORDINATOR must identify a checkout root"
	}
	if !coordinator.exactCommit(claimSHA) {
		return "CLAIM_SHA must be a complete, local commit id"
	}
	claimPath := "claims/" + id + ".md"
	recordPath := "claims/" + id + ".research.md"
	claim, ok := coordinator.readBlob(claimSHA, claimPath)
	if !ok {
		return "committed claim text unavailable"
	}
	h := header(claim)
	if problem := mismatch(h, "schema", "1", "id", id, "state", "claimed", "skills_path", skill); problem != "" {
		return problem
	}
	base, err := worktree.read("rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return "worktree has no code HEAD"
	}
	branch, err := worktree.read("symbolic-ref", "--quiet", "--short", "HEAD")
	if err != nil {
		return "worktree has no assigned branch"
	}
	if problem := mismatch(h, "base", base, "branch", branch); problem != "" {
		return problem
	}
	skillsSHA := h["skills_base"]
	if !coordinator.exactCommit(skillsSHA) {
		return "skills_base must be a complete, local commit id"
	}
	manifest, ok := coordinator.readBlob(skillsSHA, skill+"/SKILL.md")
	if !ok {
		return "pinned skill body unavailable"
	}
	found := false
	for _, line := range strings.Split(manifest, "\n") {
		if line == "name: research-before-implementation" {
			found = true
			break
		}
	}
	if !found {
		return "wrong pinned skill"
	}
	if _, ok := coordinator.readBlob(skillsSHA, skill+"/references/record.md"); !ok {
		return "pinned mandatory reference unavailable"
	}
	if problem := worktree.inspect(base); problem != "" {
		return problem
	}

	var stamp string
	if phase == "implement" {
		if problem := mismatch(h, "research", "ready", "research_record", recordPath); problem != "" {
			return problem
		}
		record, ok := coordinator.readBlob(claimSHA, recordPath)
		if !ok {
			return "committed research record unavailable"
		}
		r := header(record)
		if problem := mismatch(r, "schema", "1", "id", id, "base", base, "skills_base", skillsSHA, "skills_path", skill); problem != "" {
			return problem
		}
		stamp = r["recorded_at"]
		_, err := time.Parse(time.RFC3339, stamp)
		if err != nil || !stampPattern.MatchString(stamp) || strings.HasPrefix(stamp, "0000") {
			return "missing or invalid recorded_at (UTC)"
		}
		_, body, ok := strings.Cut(record, "\n\n")
		if !ok || strings.TrimFunc(body, asciiSpace) == "" {
			return "research record has no evidence body"
		}
	}

	fmt.Fprintf(stdout, "phase: %s\ncode-base: %s\nclaim: %s:%s\n", phase, base, claimSHA, claimPath)
	fmt.Fprintf(stdout, "skill: dev:research-before-implementation\nskill-body: %s:%s/SKILL.md\nrequired-reference: %s:%s/references/record.md\n", skillsSHA, skill, skillsSHA, skill)
	fmt.Fprintln(stdout, "統合担当が指定した Git で claim・指定版のスキル本文と必須参照を開き、このスキルを明示して使う。コードは割り当て worktree でだけ照合する。")
	if phase == "research" {
		fmt.Fprintln(stdout, "調査のみ。ソース・設定・テストを編集せず、着手前の根拠と合格条件を統合担当に返す。")
	} else {
		fmt.Fprintf(stdout, "research-record: %s:%s\nrecorded-at: %s\n", claimSHA, recordPath, stamp)
		fmt.Fprintln(stdout, "claim の範囲と着手前記録を自分で照合する。版・範囲・根拠が一致する場合に限り、割り当て先で実装する。")
	}
	return ""
}
