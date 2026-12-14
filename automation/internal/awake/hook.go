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
	h, e := os.UserHomeDir()
	return h, filepath.Join(h, "Library", "Caches", "rex-dopa-monitor"), e
}
func markLock(cache string, action func() error) error {
	f, e := os.OpenFile(filepath.Join(cache, "marks.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return e
	}
	defer f.Close()
	if e = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); e != nil {
		return e
	}
	return action()
}
func safeID(s string) bool {
	return s != "" && s != "." && s != ".." && !strings.HasPrefix(s, ".") && !strings.HasSuffix(s, ".tmp") && !strings.ContainsAny(s, "/\\\r\n\x00")
}
func claudePID() int {
	pid := os.Getppid()
	for i := 0; i < 4 && pid > 1; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		b, e := exec.CommandContext(ctx, "/bin/ps", "-o", "ppid=,comm=", "-p", strconv.Itoa(pid)).Output()
		cancel()
		f := strings.Fields(string(b))
		if e != nil || len(f) < 2 {
			return 0
		}
		if filepath.Base(strings.Join(f[1:], " ")) == "claude" {
			return pid
		}
		pid, _ = strconv.Atoi(f[0])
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
func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }

const legacyCommand = "/usr/bin/python3 $HOME/.config/mise/files/claude-awake-hook.py"

func ownedCommand(entry any, timeout int) string {
	g, ok := entry.(map[string]any)
	if !ok || len(g) != 1 {
		return ""
	}
	a, ok := g["hooks"].([]any)
	if !ok || len(a) != 1 {
		return ""
	}
	h, ok := a[0].(map[string]any)
	if !ok || len(h) != 3 || h["type"] != "command" {
		return ""
	}
	n, ok := h["timeout"].(json.Number)
	if !ok || n.String() != strconv.Itoa(timeout) {
		return ""
	}
	cmd, _ := h["command"].(string)
	return cmd
}
func settingsGroup(command string, timeout int) any {
	return map[string]any{"hooks": []any{map[string]any{"type": "command", "command": command, "timeout": timeout}}}
}
func install(path, command string, stdout io.Writer) error {
	return updateSettings(path, command, false, stdout)
}
func updateSettings(path, command string, rollback bool, stdout io.Writer) error {
	dir := filepath.Dir(path)
	if rollback {
		if _, e := os.Lstat(path); os.IsNotExist(e) {
			fmt.Fprintln(stdout, "claude-awake-hook: nothing to roll back")
			return nil
		}
	}
	if e := os.MkdirAll(dir, 0700); e != nil {
		return e
	}
	lock, e := os.OpenFile(filepath.Join(dir, ".dotfiles-settings.lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
	if e != nil {
		return e
	}
	defer lock.Close()
	if st, e := lock.Stat(); e != nil || !st.Mode().IsRegular() {
		return fmt.Errorf("invalid Claude settings lock")
	}
	if e = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); e != nil {
		return e
	}
	cfg := map[string]any{}
	f, e := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if e == nil {
		defer f.Close()
		if st, e := f.Stat(); e != nil || !st.Mode().IsRegular() {
			return fmt.Errorf("invalid Claude settings file")
		}
		d := json.NewDecoder(f)
		d.UseNumber()
		if e = d.Decode(&cfg); e != nil {
			return e
		}
		var extra any
		if d.Decode(&extra) != io.EOF || cfg == nil {
			return fmt.Errorf("settings.json が単一のオブジェクトではありません")
		}
	} else if !os.IsNotExist(e) {
		return e
	}
	if _, ok := cfg["hooks"]; !ok {
		if rollback {
			fmt.Fprintln(stdout, "claude-awake-hook: nothing to roll back")
			return nil
		}
		cfg["hooks"] = map[string]any{}
	}
	hooks, ok := cfg["hooks"].(map[string]any)
	if !ok {
		return fmt.Errorf("hooks がオブジェクトではありません")
	}
	from, to := legacyCommand, command
	if rollback {
		from, to = to, from
	}
	changed := false
	for _, p := range []struct {
		event   string
		timeout int
	}{{"UserPromptSubmit", 15}, {"Stop", 5}} {
		groups := []any{}
		if v, present := hooks[p.event]; present {
			groups, ok = v.([]any)
			if !ok {
				return fmt.Errorf("%s が配列ではありません", p.event)
			}
		}
		hasTarget := false
		for _, g := range groups {
			if ownedCommand(g, p.timeout) == to {
				hasTarget = true
				break
			}
		}
		next := make([]any, 0, len(groups)+1)
		for _, g := range groups {
			if ownedCommand(g, p.timeout) != from {
				next = append(next, g)
				continue
			}
			// ユーザーの matcher や設定で変わったグループは所有していない。
			changed = true
			if !hasTarget {
				next = append(next, settingsGroup(to, p.timeout))
				hasTarget = true
			}
		}
		if !rollback && !hasTarget {
			next = append(next, settingsGroup(to, p.timeout))
			changed = true
		}
		if len(next) > 0 {
			hooks[p.event] = next
		}
	}
	if !changed {
		if rollback {
			fmt.Fprintln(stdout, "claude-awake-hook: nothing to roll back")
		} else {
			fmt.Fprintln(stdout, "claude-awake-hook: already installed")
		}
		return nil
	}
	b, e := json.MarshalIndent(cfg, "", "  ")
	if e != nil {
		return e
	}
	if e = atomic(path, append(b, '\n')); e != nil {
		return e
	}
	if rollback {
		fmt.Fprintln(stdout, "claude-awake-hook: rolled back")
	} else {
		fmt.Fprintln(stdout, "claude-awake-hook: installed")
	}
	return nil
}

func Hook(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	home, cache, e := homePaths()
	if e != nil {
		fmt.Fprintln(stderr, e)
		return 2
	}
	if len(args) > 0 {
		if len(args) != 1 || (args[0] != "--install" && args[0] != "--rollback") {
			return 2
		}
		exe, e := os.Executable()
		if e == nil {
			e = updateSettings(filepath.Join(home, ".claude", "settings.json"), shellQuote(exe)+" awake-hook", args[0] == "--rollback", stdout)
		}
		if e != nil {
			fmt.Fprintln(stderr, e)
			return 2
		}
		return 0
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
