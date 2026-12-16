// Package jobfailure は Claude Code の SessionStart hook で、開いている job-failure イシューを知らせる。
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

	"github.com/gw31415/dotfiles/automation/internal/paths"
)

const (
	defaultOwner   = "gw31415"
	maxResultBytes = 128 << 10
)

var (
	ownerPattern     = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9-]{0,38}$")
	repoPattern      = regexp.MustCompile("^[A-Za-z0-9_.-]{1,100}$")
	errInvalidSearch = errors.New("invalid GitHub search result")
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

const (
	hookTTL   = 10 * time.Minute
	hookLimit = 20
)

type hookRow struct {
	Number     int64 `json:"number"`
	Repository struct {
		Name string `json:"nameWithOwner"`
	} `json:"repository"`
}

func parseHook(data []byte) ([]hookRow, error) {
	var raw []json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil || raw == nil || len(raw) > hookLimit {
		return nil, errInvalidSearch
	}
	rows := make([]hookRow, 0, len(raw))
	for _, item := range raw {
		var row hookRow
		if json.Unmarshal(item, &row) == nil && row.Number > 0 && validRepository(row.Repository.Name, defaultOwner) {
			rows = append(rows, row)
		}
	}
	return rows, nil
}

func readRegular(path string, limit int64) ([]byte, os.FileInfo, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	defer file.Close()
	meta, err := file.Stat()
	if err != nil {
		return nil, nil, err
	}
	stat, ok := meta.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != os.Geteuid() || !meta.Mode().IsRegular() || meta.Size() > limit {
		return nil, nil, errors.New("unexpected file")
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return nil, nil, err
	}
	if int64(len(data)) > limit {
		return nil, nil, errors.New("file too large")
	}
	return data, meta, nil
}

func hookGH(home string) string {
	if executable, err := exec.LookPath("gh"); err == nil {
		return executable
	}
	for _, path := range []string{filepath.Join(home, ".local", "share", "mise", "shims", "gh"), "/opt/homebrew/bin/gh"} {
		if _, err := os.Stat(path); err == nil {
			return path
		}
	}
	return ""
}

func hookRows(home string) []hookRow {
	cache := filepath.Join(home, ".cache", "claude-job-failures.json")
	var old []hookRow
	if data, meta, err := readRegular(cache, maxResultBytes); err == nil {
		if parsed, err := parseHook(data); err == nil {
			old = parsed
			if time.Since(meta.ModTime()) < hookTTL {
				return old
			}
		}
	}
	executable := hookGH(home)
	if executable == "" {
		return old
	}
	args := []string{"search", "issues", "--owner", defaultOwner, "--label", "job-failure",
		"--state", "open", "--limit", "20", "--json", "number,repository"}
	data, err := readGH(executable, "", 5*time.Second, args)
	if err != nil {
		return old
	}
	rows, err := parseHook(data)
	if err != nil {
		return old
	}
	if encoded, err := json.Marshal(rows); err == nil {
		if err := os.MkdirAll(filepath.Dir(cache), 0700); err == nil {
			_ = atomicWrite(cache, encoded)
		}
	}
	return rows
}

func reportHook(home string, stdout io.Writer) {
	var issues []identity
	seen := make(map[identity]bool)
	for _, row := range hookRows(home) {
		issue := identity{row.Repository.Name, row.Number}
		if seen[issue] {
			continue
		}
		seen[issue] = true
		issues = append(issues, issue)
	}
	if len(issues) == 0 {
		return
	}
	sortIdentities(issues)
	fmt.Fprintln(stdout, "未対応の定期ジョブの失敗があります (dotfiles:job-failures スキル):")
	// Never interpolate issue titles, bodies, or URLs returned by GitHub into the session.
	for _, issue := range issues {
		fmt.Fprintf(stdout, "- %s#%d: https://github.com/%s/issues/%d\n", issue.Repository, issue.Number, issue.Repository, issue.Number)
	}
	fmt.Fprintln(stdout, "関係する作業のときや、聞かれたときに扱う。成功時は CI がイシューを閉じる。")
}

// Hook supplies identity-only SessionStart context. Stdin is intentionally unused.
func Hook(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	if len(args) != 0 {
		fmt.Fprintln(stderr, "usage: dotops job-failure-hook")
		return 2
	}
	if home, err := paths.Home(); err == nil {
		reportHook(home, stdout)
	}
	return 0
}
