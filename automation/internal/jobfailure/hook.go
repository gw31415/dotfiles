package jobfailure

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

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
	cache := filepath.Join(home, ".cache", "claude-job-failures-v2.json")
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
	home, homeErr := os.UserHomeDir()
	switch {
	case len(args) == 0:
		if homeErr == nil && filepath.IsAbs(home) {
			reportHook(home, stdout)
		}
		return 0
	case len(args) == 1 && (args[0] == "--install" || args[0] == "--rollback"):
		update := installHook
		action, changedStatus, noChangeStatus := "install", "installed", "already installed"
		if args[0] == "--rollback" {
			update = rollbackHook
			action, changedStatus, noChangeStatus = "rollback", "restored legacy", "no managed Go hook to restore"
		}
		executable, executableErr := os.Executable()
		if homeErr == nil && executableErr == nil && filepath.IsAbs(home) && filepath.IsAbs(executable) {
			if changed, err := update(home, executable); err == nil {
				status := noChangeStatus
				if changed {
					status = changedStatus
				}
				fmt.Fprintln(stdout, "claude-job-failures: hook", status)
				return 0
			}
		}
		fmt.Fprintf(stderr, "claude-job-failures: hook %s failed; settings not replaced\n", action)
		return 1
	default:
		fmt.Fprintln(stderr, "usage: dotops job-failure-hook [--install|--rollback]")
		return 2
	}
}
