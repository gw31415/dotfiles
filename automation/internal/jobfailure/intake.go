package jobfailure

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
)

const (
	defaultOwner     = "gw31415"
	repositoryOrigin = "https://api.github.com/repos/"
	intakeLimit      = 200
	pageSize         = 100
	maxResultBytes   = 128 << 10
)

var (
	ownerPattern     = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9-]{0,38}$")
	repoPattern      = regexp.MustCompile("^[A-Za-z0-9_.-]{1,100}$")
	errInvalidSearch = errors.New("invalid or incomplete GitHub search")
	errTooLarge      = errors.New("GitHub result too large")
)

type identity struct {
	Repository string `json:"repository"`
	Number     int64  `json:"number"`
}

func validRepository(repository, owner string) bool {
	org, name, ok := strings.Cut(repository, "/")
	return ok && strings.EqualFold(org, owner) && name != "." && name != ".." && repoPattern.MatchString(name) && ownerPattern.MatchString(org)
}

func sortIdentities(issues []identity) {
	sort.Slice(issues, func(i, j int) bool {
		if issues[i].Repository == issues[j].Repository {
			return issues[i].Number < issues[j].Number
		}
		return issues[i].Repository < issues[j].Repository
	})
}

type searchRow struct {
	RepositoryURL string `json:"repository_url"`
	Number        int64  `json:"number"`
}

type searchPage struct {
	Count      *int        `json:"total_count"`
	Incomplete *bool       `json:"incomplete_results"`
	Items      []searchRow `json:"items"`
}

func searchIntake(state, owner string) ([]identity, error) {
	issues := make([]identity, 0)
	seen := make(map[identity]bool)
	total := -1
	for page := 1; page <= 2; page++ {
		// gh switches to POST by default when fields are passed. Project identities at the CLI boundary.
		args := []string{"api", "--hostname", "github.com", "--method", "GET", "search/issues",
			"-f", "q=user:" + owner + " is:issue is:open label:job-failure",
			"-F", fmt.Sprintf("per_page=%d", pageSize), "-F", fmt.Sprintf("page=%d", page),
			"--jq", "{total_count,incomplete_results,items:[.items[]|{number,repository_url}]}"}
		data, err := readGH("gh", state, 15*time.Second, args)
		if err != nil {
			return nil, err
		}
		var result searchPage
		if json.Unmarshal(data, &result) != nil || result.Incomplete == nil || *result.Incomplete ||
			result.Count == nil || *result.Count < 0 || *result.Count >= intakeLimit ||
			(total != -1 && total != *result.Count) || result.Items == nil ||
			len(result.Items) != min(pageSize, *result.Count-len(issues)) {
			return nil, errInvalidSearch
		}
		total = *result.Count
		for _, row := range result.Items {
			repo, ok := strings.CutPrefix(row.RepositoryURL, repositoryOrigin)
			if !ok || !validRepository(repo, owner) || row.Number <= 0 {
				return nil, errInvalidSearch
			}
			issue := identity{strings.ToLower(repo), row.Number}
			if seen[issue] {
				return nil, errInvalidSearch
			}
			seen[issue] = true
			issues = append(issues, issue)
		}
		if len(issues) == total {
			sortIdentities(issues)
			return issues, nil
		}
	}
	return nil, errInvalidSearch
}

type cappedBuffer struct{ buffer bytes.Buffer }

// Write fails rather than returning a partially parsed result once the limit is crossed.
func (b *cappedBuffer) Write(p []byte) (int, error) {
	if len(p) > maxResultBytes-b.buffer.Len() {
		return 0, errTooLarge
	}
	return b.buffer.Write(p)
}

func readGH(executable, dir string, timeout time.Duration, args []string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, executable, args...)
	cmd.Dir = dir
	cmd.Env = append(cmd.Environ(), "GH_HOST=github.com", "GH_PROMPT_DISABLED=1")
	cmd.WaitDelay = 250 * time.Millisecond
	var output cappedBuffer
	cmd.Stdout = &output
	if err := cmd.Run(); err != nil {
		return nil, err
	}
	return output.buffer.Bytes(), nil
}

func ownMode(meta os.FileInfo, want os.FileMode) bool {
	st, ok := meta.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid() && meta.Mode() == want
}

func lockFile(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
	if err != nil {
		return nil, err
	}
	meta, err := file.Stat()
	if err == nil && !ownMode(meta, 0600) {
		err = errors.New("lock file is not a private owned regular file")
	}
	if err == nil {
		err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	}
	if err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func atomicWrite(path string, data []byte) error {
	staged, err := os.CreateTemp(filepath.Dir(path), ".job-failure-")
	if err != nil {
		return err
	}
	name := staged.Name()
	defer os.Remove(name)
	defer staged.Close()
	if err := staged.Chmod(0600); err != nil {
		return err
	}
	if _, err := staged.Write(data); err != nil {
		return err
	}
	if err := staged.Sync(); err != nil {
		return err
	}
	if err := staged.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}

func refresh(state, owner string) (int, error) {
	if err := os.MkdirAll(state, 0700); err != nil {
		return 0, err
	}
	meta, err := os.Lstat(state)
	if err != nil || !ownMode(meta, os.ModeDir|0700) {
		return 0, errors.New("intake state is not a private owned directory")
	}
	lock, err := lockFile(filepath.Join(state, ".lock"))
	if err != nil {
		return 0, err
	}
	defer lock.Close()
	issues, err := searchIntake(state, owner)
	if err != nil {
		return 0, err
	}
	record := struct {
		Schema     int        `json:"schema"`
		OpenIssues []identity `json:"open_issues"`
	}{1, issues}
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return 0, err
	}
	return len(issues), atomicWrite(filepath.Join(state, "open.json"), append(encoded, '\n'))
}

func refreshConfigured() (int, error) {
	owner, set := os.LookupEnv("JOB_FAILURE_OWNER")
	if !set {
		owner = defaultOwner
	}
	state := os.Getenv("XDG_STATE_HOME")
	if state == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return 0, err
		}
		state = filepath.Join(home, ".local", "state")
	}
	if !ownerPattern.MatchString(owner) || !filepath.IsAbs(state) {
		return 0, errors.New("invalid intake configuration")
	}
	return refresh(filepath.Join(state, "job-failure-intake"), owner)
}

// Run refreshes the private read-only OCI snapshot. Like the original dispatcher, it has no flags.
func Run(_ []string, stdout, stderr io.Writer) int {
	count, err := refreshConfigured()
	if err != nil {
		fmt.Fprintln(stderr, "job-failure: 失敗一覧の取得を中止。前回の一覧は変更していません")
		return 1
	}
	fmt.Fprintf(stdout, "job-failure: 取得した未解決の失敗 %d 件（ローカル一覧のみ更新）\n", count)
	return 0
}
