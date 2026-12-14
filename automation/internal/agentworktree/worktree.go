// Package agentworktree manages only receipt-owned Git worktrees on OCI.
package agentworktree

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

var (
	jobID    = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	commitID = regexp.MustCompile(`^(?:[a-f0-9]{40}|[a-f0-9]{64})$`)
)

type identity struct {
	Common string `json:"common"`
	Linked string `json:"linked"`
}

type job struct {
	action, repo, root, id, ref string
}

// Run keeps stdout reserved for one JSON receipt summary on success.
func Run(args []string, stdout, stderr io.Writer) int {
	if len(args) != 5 || (args[0] != "create" && args[0] != "finish") {
		fmt.Fprintln(stderr, "usage: agent-worktree {create|finish} repo root job ref")
		return 2
	}
	j := job{args[0], args[1], args[2], args[3], args[4]}
	if err := j.run(stdout); err != nil {
		fmt.Fprintln(stderr, "拒否:", err)
		return 1
	}
	return 0
}

func realPath(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(abs)
}

func git(repo string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
	// A caller's Git environment must not redirect the index, HEAD or worktree.
	cmd.Env = make([]string, 0)
	for _, env := range os.Environ() {
		if !strings.HasPrefix(env, "GIT_") {
			cmd.Env = append(cmd.Env, env)
		}
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	data, err := cmd.Output()
	if err != nil && stderr.Len() != 0 {
		err = fmt.Errorf("%w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return strings.TrimSuffix(string(data), "\n"), err
}

func gitDir(repo string) (string, error) {
	return git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir")
}

func privateRoot(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	resolved, err := realPath(abs)
	if err != nil {
		return "", err
	}
	info, err := os.Lstat(abs)
	if err != nil {
		return "", err
	}
	if resolved != abs || !info.IsDir() {
		return "", errors.New("実体のある専用ディレクトリが必要")
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Getuid()) || info.Mode().Perm()&0077 != 0 {
		return "", errors.New("専用ディレクトリは実行係の所有、権限 0700 が必要")
	}
	return abs, nil
}

func (j job) run(stdout io.Writer) error {
	if !jobID.MatchString(j.id) {
		return errors.New("ジョブ ID が不正")
	}
	root, err := privateRoot(j.root)
	if err != nil {
		return err
	}
	repo, err := realPath(j.repo)
	if err != nil {
		return err
	}
	common, err := gitDir(repo)
	if err != nil {
		return err
	}
	target := filepath.Join(root, j.id)
	receipt := target + ".json"
	lock, err := os.OpenFile(filepath.Join(root, ".lock"), os.O_CREATE|os.O_WRONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	lockInfo, err := lock.Stat()
	if err != nil {
		return err
	}
	if !lockInfo.Mode().IsRegular() {
		return errors.New("ロックは通常ファイルでなければならない")
	}
	for {
		err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX)
		if !errors.Is(err, syscall.EINTR) {
			break
		}
	}
	if err != nil {
		return err
	}

	if j.action == "create" {
		err = j.create(repo, common, target, receipt)
	} else {
		err = j.finish(repo, common, target, receipt)
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(stdout).Encode(struct {
		Job    string `json:"job"`
		Path   string `json:"path"`
		Action string `json:"action"`
	}{j.id, target, j.action})
}

func (j job) create(repo, common, target, receipt string) error {
	for _, path := range []string{target, receipt} {
		_, err := os.Lstat(path)
		if err == nil {
			return errors.New("既存のジョブ・ディレクトリは上書きしない")
		}
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if !commitID.MatchString(j.ref) {
		return errors.New("基準は完全なコミット SHA で指定する")
	}
	kind, err := git(repo, "cat-file", "-t", j.ref)
	if err != nil {
		return err
	}
	if kind != "commit" {
		return errors.New("基準はコミットでなければならない")
	}
	if _, err := git(repo, "worktree", "add", "--detach", "--", target, j.ref); err != nil {
		return err
	}
	linked, err := git(target, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return err
	}
	f, err := os.OpenFile(receipt, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	err = json.NewEncoder(f).Encode(identity{common, linked})
	return errors.Join(err, f.Close())
}

func (j job) finish(repo, common, target, receipt string) error {
	// The caller must stop the worker first; the root lock only serializes helper invocations.
	resolved, err := realPath(target)
	if err != nil || resolved != target {
		return errors.New("ジョブの実体を確認できない")
	}
	f, err := os.OpenFile(receipt, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("ジョブの受領記録は通常ファイルでなければならない")
	}
	const maxReceipt = 65536
	raw, err := io.ReadAll(io.LimitReader(f, maxReceipt+1))
	if err != nil {
		return err
	}
	var recorded map[string]string
	if len(raw) > maxReceipt || json.Unmarshal(raw, &recorded) != nil {
		return errors.New("ジョブの受領記録が不正")
	}
	actualCommon, err := gitDir(target)
	if err != nil {
		return err
	}
	linked, err := git(target, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return err
	}
	if len(recorded) != 2 || recorded["common"] != common || recorded["linked"] != linked || actualCommon != common || linked == common {
		return errors.New("この実行係が作った linked worktree ではない")
	}
	status, err := git(target, "status", "--porcelain=v1", "--untracked-files=all", "--ignored", "--ignore-submodules=none")
	if err != nil {
		return err
	}
	if status != "" {
		return errors.New("未保存・未追跡・ignore ファイルがあるため保持")
	}
	if j.ref != "refs/heads/main" && j.ref != "refs/remotes/origin/main" {
		return errors.New("取り込み先は main の参照で指定する")
	}
	retained, err := git(repo, "rev-parse", "--verify", j.ref+"^{commit}")
	if err != nil {
		return err
	}
	head, err := git(target, "rev-parse", "HEAD")
	if err != nil {
		return err
	}
	if _, err := git(repo, "merge-base", "--is-ancestor", head, retained); err != nil {
		return errors.New("HEAD が main に含まれないため保持")
	}
	if _, err := git(repo, "worktree", "remove", "--", target); err != nil {
		return err
	}
	return os.Remove(receipt)
}
