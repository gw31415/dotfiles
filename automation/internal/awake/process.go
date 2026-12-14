package awake

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type row struct {
	pid, ppid, pgid, uid int
	tty, name, args      string
}

func ps(ctx context.Context, opts ...string) ([]string, error) {
	ctx, c := context.WithTimeout(ctx, 20*time.Second)
	defer c()
	b, e := exec.CommandContext(ctx, "/bin/ps", opts...).Output()
	return strings.Split(string(b), "\n"), e
}
func splitN(s string, n int) []string {
	var x []string
	for len(x) < n-1 {
		s = strings.TrimSpace(s)
		if s == "" {
			return x
		}
		i := strings.IndexAny(s, " \t")
		if i < 0 {
			return append(x, s)
		}
		x = append(x, s[:i])
		s = s[i:]
	}
	if s = strings.TrimSpace(s); s != "" {
		x = append(x, s)
	}
	return x
}
func psRows(ctx context.Context) ([]row, error) {
	lines, e := ps(ctx, "-A", "-ww", "-o", "pid=,args=")
	if e != nil {
		return nil, e
	}
	args := map[int]string{}
	for _, l := range lines {
		f := splitN(l, 2)
		if len(f) == 2 {
			pid, e := strconv.Atoi(f[0])
			if e == nil {
				args[pid] = f[1]
			}
		}
	}
	lines, e = ps(ctx, "-A", "-ww", "-o", "pid=,ppid=,pgid=,uid=,tty=,comm=")
	if e != nil {
		return nil, e
	}
	var rows []row
	for _, l := range lines {
		f := splitN(l, 6)
		if len(f) != 6 {
			continue
		}
		var v [4]int
		valid := true
		for i := range v {
			v[i], e = strconv.Atoi(f[i])
			if e != nil {
				valid = false
				break
			}
		}
		if valid && v[0] > 0 {
			rows = append(rows, row{v[0], v[1], v[2], v[3], f[4], strings.TrimLeft(filepath.Base(f[5]), "-"), args[v[0]]})
		}
	}
	return rows, nil
}
func cpuTimes(ctx context.Context) (map[int]string, error) {
	lines, e := ps(ctx, "-A", "-o", "pid=,time=")
	if e != nil {
		return nil, e
	}
	cpu := map[int]string{}
	for _, l := range lines {
		f := strings.Fields(l)
		if len(f) == 2 {
			pid, e := strconv.Atoi(f[0])
			if e == nil {
				cpu[pid] = f[1]
			}
		}
	}
	return cpu, nil
}
func words(s string) map[string]bool {
	m := map[string]bool{}
	for _, w := range strings.Fields(s) {
		m[w] = true
	}
	return m
}

var shells = words("sh bash zsh fish dash ksh tcsh csh nu")
var interactive = words("nvim vim vi view less more man most top htop btop claude tig lazygit yazi hunk")
var shortFlags = regexp.MustCompile(`^-[a-zA-Z]+$`)

const snapshot = "/.claude/shell-snapshots/"
const vm = "com.apple.Virtualization.VirtualMachine"

func commandMode(args string) bool {
	tok := strings.Fields(args)
	for i := 1; i < len(tok); i++ {
		s := tok[i]
		if s == "--command" || !strings.HasPrefix(s, "-") || shortFlags.MatchString(s) && strings.Contains(s, "c") {
			return true
		}
	}
	return false
}
func workProcesses(rows []row, uid int) map[int]string {
	by := map[int]row{}
	kids := map[int][]int{}
	rex := map[int]bool{}
	seen := map[int]bool{}
	work := map[int]string{}
	for _, r := range rows {
		by[r.pid] = r
		kids[r.ppid] = append(kids[r.ppid], r.pid)
		if r.name == "rex" && strings.HasPrefix(r.args, "/") && strings.Contains(r.args, "/Rex Server.app/Contents/MacOS/rex server ") {
			rex[r.pid] = true
		}
	}
	allWork := func(pid int, reason string) {
		stack := []int{pid}
		for len(stack) > 0 {
			p := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if _, ok := work[p]; ok {
				continue
			}
			work[p] = reason
			seen[p] = true
			stack = append(stack, kids[p]...)
		}
	}
	var visit func(int, string)
	visit = func(pid int, under string) {
		if seen[pid] {
			return
		}
		seen[pid] = true
		r := by[pid]
		next := ""
		switch {
		case under != "" && !(under == "claude" && strings.Contains(r.args, snapshot) || under != "claude" && shells[r.name]):
			next = under
		case r.name == "login" || shells[r.name] && !commandMode(r.args):
		case interactive[r.name]:
			next = r.name
		default:
			allWork(pid, "rex:"+r.name)
			return
		}
		for _, k := range kids[pid] {
			visit(k, next)
		}
	}
	ttys := map[string]bool{}
	for _, r := range rows {
		if rex[r.ppid] && r.tty != "??" && r.tty != "" {
			visit(r.pid, "")
			ttys[r.tty] = true
		}
	}
	for _, r := range rows {
		if r.uid == uid && ttys[r.tty] {
			visit(r.pid, "")
		}
	}
	for _, r := range rows {
		if r.uid == uid && r.name == "claude" {
			for _, k := range kids[r.pid] {
				if strings.Contains(by[k].args, snapshot) {
					allWork(k, "claude:bash")
				}
			}
		}
	}
	for _, r := range rows {
		if r.uid != uid {
			continue
		}
		_, leader := by[r.pgid]
		if r.ppid == 1 && r.pgid != r.pid && !leader && !strings.HasSuffix(r.name, "crashpad_handler") {
			allWork(r.pid, "orphan:"+r.name)
		} else if r.name == vm || strings.Contains(r.args, vm) {
			allWork(r.pid, "cowork-vm")
		}
	}
	return work
}

type tracked struct {
	cpu    string
	since  time.Time
	logged bool
}

func dropStale(procs map[int]string, cpu map[int]string, track map[int]tracked, now time.Time) (map[int]string, map[int]string) {
	kept, newly := map[int]string{}, map[int]string{}
	for p, why := range procs {
		old, ok := track[p]
		if !ok || old.cpu != cpu[p] {
			old = tracked{cpu: cpu[p], since: now}
			track[p] = old
		}
		if (strings.HasPrefix(why, "orphan:") || strings.HasPrefix(why, "claude:")) && now.Sub(old.since) >= 30*time.Minute {
			if !old.logged {
				newly[p] = why
				old.logged = true
				track[p] = old
			}
			continue
		}
		kept[p] = why
	}
	for p := range track {
		if _, ok := procs[p]; !ok {
			delete(track, p)
		}
	}
	return kept, newly
}
func transcriptWorking(path string, offset int64) bool {
	f, e := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if e != nil {
		return true
	}
	defer f.Close()
	st, e := f.Stat()
	if e != nil || !st.Mode().IsRegular() {
		return true
	}
	start := max(offset, st.Size()-(1<<20))
	if _, e = f.Seek(start, io.SeekStart); e != nil {
		return true
	}
	b, e := io.ReadAll(io.LimitReader(f, 1<<20))
	if e != nil {
		return true
	}
	lines := bytes.Split(b, []byte("\n"))
	if start > offset {
		lines = lines[1:]
	}
	working := true
	for _, line := range lines {
		var v struct {
			Type, Subtype string
			Message       struct{ Content json.RawMessage }
		}
		if json.Unmarshal(line, &v) != nil {
			continue
		}
		switch v.Type {
		case "system":
			if v.Subtype == "stop_hook_summary" {
				working = false
			}
		case "user", "assistant", "api-request":
			var content string
			if json.Unmarshal(v.Message.Content, &content) != nil {
				content = string(v.Message.Content)
			}
			working = !strings.Contains(content, "[Request interrupted by user")
		}
	}
	return working
}
func claudeSessions(rows []row, dir string) map[string]bool {
	alive := map[int]bool{}
	for _, r := range rows {
		if r.name == "claude" && r.uid == os.Getuid() {
			alive[r.pid] = true
		}
	}
	sessions := map[string]bool{}
	entries, e := os.ReadDir(dir)
	if e != nil {
		return sessions
	}
	for _, entry := range entries {
		id := entry.Name()
		if !safeID(id) || !entry.Type().IsRegular() {
			continue
		}
		p := filepath.Join(dir, id)
		b, e := os.ReadFile(p)
		if e != nil {
			continue
		}
		var m mark
		if json.Unmarshal(b, &m) != nil || m.Size < 0 {
			continue
		}
		if !alive[m.PID] { // 同じ ID の新しい印を、古い PID の検査で消さない。
			markLock(filepath.Dir(dir), func() error {
				if cur, e := os.ReadFile(p); e == nil && bytes.Equal(cur, b) {
					return os.Remove(p)
				}
				return nil
			})
			continue
		}
		if transcriptWorking(m.Transcript, m.Size) {
			sessions[id] = true
		}
	}
	return sessions
}

type scanResult struct {
	procs map[int]string
	cc    map[string]bool
}

func scanLoop(ctx context.Context, cache string, out chan<- scanResult, log func(...any)) {
	dir := filepath.Join(cache, "claude")
	track := map[int]tracked{}
	mtime := func() time.Time {
		if st, e := os.Stat(dir); e == nil {
			return st.ModTime()
		}
		return time.Time{}
	}
	for ctx.Err() == nil {
		before := mtime()
		rows, e := psRows(ctx)
		if e != nil {
			log("process scan failed:", e)
		} else if cpu, e := cpuTimes(ctx); e != nil {
			log("CPU scan failed:", e)
		} else {
			procs, stale := dropStale(workProcesses(rows, os.Getuid()), cpu, track, time.Now())
			for pid, why := range stale {
				log("stale:", pid, why)
			}
			select {
			case out <- scanResult{procs, claudeSessions(rows, dir)}:
			case <-ctx.Done():
				return
			}
		}
		for i := 0; i < 20; i++ {
			timer := time.NewTimer(interval)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			if !mtime().Equal(before) {
				break
			}
		}
	}
}
