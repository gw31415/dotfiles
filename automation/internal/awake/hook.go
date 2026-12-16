package awake

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gw31415/dotfiles/automation/internal/paths"
)

const interval = 100 * time.Millisecond
const gate = 10 * time.Second

func atomic(path string, b []byte) error {
	f, e := os.CreateTemp(filepath.Dir(path), ".awake-*.tmp")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	if _, e = f.Write(b); e != nil {
		f.Close()
		return e
	}
	if e = f.Close(); e != nil {
		return e
	}
	return os.Rename(f.Name(), path)
}
func homePaths() (string, string, error) {
	h, e := paths.Home()
	return h, filepath.Join(h, "Library", "Caches", "rex-dopa-monitor"), e
}
func markLock(cache string, action func() error) error {
	f, e := os.OpenFile(filepath.Join(cache, "marks.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return e
	}
	defer f.Close()
	// 監視側が印を消している間や、同時に送った別のプロンプトとは少し待って順に取る。
	for deadline := time.Now().Add(2 * time.Second); ; {
		e = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if e != syscall.EWOULDBLOCK || time.Now().After(deadline) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if e != nil {
		return e
	}
	return action()
}
func safeID(s string) bool {
	return s != "" && s != "." && s != ".." && !strings.HasPrefix(s, ".") && !strings.HasSuffix(s, ".tmp") && !strings.ContainsAny(s, "/\\\r\n\x00")
}

// claudePID は hook の親をたどって claude のプロセスを探す (ps は 1 回だけ)。
func claudePID() int {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	b, e := exec.CommandContext(ctx, "/bin/ps", "-A", "-o", "pid=,ppid=,comm=").Output()
	cancel()
	if e != nil {
		return 0
	}
	type proc struct {
		ppid int
		name string
	}
	procs := map[int]proc{}
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Fields(l)
		if len(f) < 3 {
			continue
		}
		pid, e1 := strconv.Atoi(f[0])
		ppid, e2 := strconv.Atoi(f[1])
		if e1 == nil && e2 == nil {
			procs[pid] = proc{ppid, filepath.Base(strings.Join(f[2:], " "))}
		}
	}
	pid := os.Getppid()
	for i := 0; i < 4 && pid > 1; i++ {
		p, ok := procs[pid]
		if !ok {
			return 0
		}
		if p.name == "claude" {
			return pid
		}
		pid = p.ppid
	}
	return 0
}
func acked(path, id string, marked time.Time) bool {
	f, e := os.Open(path)
	if e != nil {
		return false
	}
	defer f.Close()
	st, e := f.Stat()
	if e != nil || st.ModTime().Before(marked) {
		return false
	}
	b, e := io.ReadAll(io.LimitReader(f, 1<<20))
	if e != nil {
		return false
	}
	lines := strings.Split(string(b), "\n")
	s, ok := strings.CutPrefix(lines[0], "pid ")
	if !ok {
		return false
	}
	pid, e := strconv.Atoi(s)
	if e != nil || pid <= 1 || syscall.Kill(pid, 0) != nil {
		return false
	}
	for _, line := range lines[1:] {
		if line == id {
			return true
		}
	}
	return false
}

type mark struct {
	PID        int     `json:"pid"`
	Transcript string  `json:"transcript"`
	Size       int64   `json:"size"`
	At         float64 `json:"at"`
}
type prompt struct {
	Event      string `json:"hook_event_name"`
	SID        string `json:"session_id"`
	Transcript string `json:"transcript_path"`
}

func awaitPrompt(cache string, p prompt, pid int, now func() time.Time, sleep func(time.Duration), ready func(string, string, time.Time) bool) error {
	var size int64
	if st, e := os.Stat(p.Transcript); e == nil {
		size = st.Size()
	}
	dir := filepath.Join(cache, "claude")
	if e := os.MkdirAll(dir, 0700); e != nil {
		return e
	}
	b, _ := json.Marshal(mark{pid, p.Transcript, size, float64(now().UnixNano()) / 1e9})
	path := filepath.Join(dir, p.SID)
	if e := markLock(cache, func() error { return atomic(path, b) }); e != nil {
		return e
	}
	st, e := os.Stat(path)
	if e != nil {
		return e
	}
	deadline := now().Add(gate)
	for now().Before(deadline) {
		if ready(filepath.Join(cache, "working"), "cc-"+p.SID, st.ModTime()) {
			return nil
		}
		sleep(interval)
	}
	return fmt.Errorf("10 秒間 ACK がありません")
}
func Hook(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	_, cache, e := homePaths()
	if e != nil {
		fmt.Fprintln(stderr, e)
		return 2
	}
	if len(args) > 0 {
		fmt.Fprintln(stderr, "usage: dotops awake-hook (Claude Code の UserPromptSubmit・Stop hook)")
		return 2
	}
	if runtime.GOOS != "darwin" {
		return 0
	}
	st, e := os.Stat(cache)
	if e != nil || !st.IsDir() {
		return 0
	}
	var p prompt
	if json.NewDecoder(io.LimitReader(stdin, 1<<20)).Decode(&p) != nil || p.Event != "UserPromptSubmit" {
		return 0
	}
	pid := claudePID()
	if !safeID(p.SID) || pid == 0 {
		fmt.Fprintln(stderr, "Claude セッションの識別に失敗しました")
		return 2
	}
	if e = awaitPrompt(cache, p, pid, time.Now, time.Sleep, acked); e != nil {
		fmt.Fprintln(stderr, e, "\nMac が途中で寝ないことを確かめられません。launchctl kickstart -k gui/$(id -u)/dev.mise.rex-dopa-monitor で起こしてから送り直してください")
		return 2
	}
	return 0
}
