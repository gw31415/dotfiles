// Package rexreap removes abandoned, managed Rex sessions after preserving their output.
package rexreap

import (
	"github.com/gw31415/dotfiles/automation/internal/paths"
	"github.com/gw31415/dotfiles/automation/internal/rexlabel"

	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

var sessionID = regexp.MustCompile("^session:([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$")

const (
	endedGrace = 2 * 60
	idleLimit  = 60 * 60
	psMaxBytes = 4 * 1024 * 1024
)

type record struct {
	FP    string   `json:"fp"`
	Since *float64 `json:"since"`
}

type session struct {
	ID    string `json:"session_id"`
	Label string `json:"label"`
}

type inventory struct {
	Sessions []session `json:"sessions"`
}

type paneList struct {
	Blocks []struct {
		ID string `json:"block_id"`
	} `json:"blocks"`
}

type scan struct {
	states  []string
	fp      string
	screens []string
}

type reaper struct {
	rexPath, statePath string
	now                float64
	classify           classifier
}

func findRex(home string) string {
	for index, c := range []string{os.Getenv("REX"), "rex", filepath.Join(home, "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex")} {
		if c == "" {
			continue
		}
		// 明示された相対パスを PATH で引き直さない。
		if index == 0 && !filepath.IsAbs(c) {
			c = "./" + c
		}
		if p, err := exec.LookPath(c); err == nil {
			return p
		}
	}
	return ""
}

func output(timeout time.Duration, path string, args []string, env []string) (int, string) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.Env = env
	cmd.WaitDelay = time.Second
	raw, err := cmd.Output()
	if ctx.Err() != nil {
		return 124, ""
	}
	if err != nil {
		var e *exec.ExitError
		if errors.As(err, &e) {
			return e.ExitCode(), ""
		}
		return 1, ""
	}
	if !utf8.Valid(raw) {
		return 1, ""
	}
	return 0, strings.ReplaceAll(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\r", "\n")
}

func (r reaper) rex(args ...string) (int, string) {
	return output(30*time.Second, r.rexPath, append([]string{"--autostart=false", "--color", "never"}, args...), nil)
}

func snapshot() *processes {
	code, raw := output(5*time.Second, "ps", []string{"-axww", "-o", "pid=,ppid=,stat=,tty=,lstart=,ucomm=,args="}, append(os.Environ(), "LC_ALL=C"))
	if code != 0 || len(raw) > psMaxBytes {
		return nil
	}
	return parseProcesses(raw)
}

func readJSON[T any](r reaper, args ...string) (T, bool) {
	var value T
	code, raw := r.rex(args...)
	ok := code == 0 && json.Unmarshal([]byte(raw), &value) == nil
	return value, ok
}

func (r reaper) inventory() (map[string]string, []session, bool) {
	list, ok := readJSON[inventory](r, "ls", "--json")
	if !ok || list.Sessions == nil {
		return nil, nil, false
	}
	labels := make(map[string]string)
	for _, s := range list.Sessions {
		if _, duplicate := labels[s.ID]; duplicate {
			return nil, nil, false
		}
		labels[s.ID] = s.Label
	}
	return labels, list.Sessions, true
}

func (r reaper) hasLabel(id, label string) bool {
	labels, _, ok := r.inventory()
	return ok && labels[id] == label
}

func (r reaper) scan(id string, processes func() *processes) (scan, bool) {
	list, ok := readJSON[paneList](r, "block", "ls", "-s", id, "--json")
	if !ok || len(list.Blocks) == 0 {
		return scan{}, false
	}
	ids := make([]string, 0, len(list.Blocks))
	seen := make(map[string]bool)
	for _, b := range list.Blocks {
		if b.ID == "" || strings.HasPrefix(b.ID, "-") || seen[b.ID] {
			return scan{}, false
		}
		seen[b.ID] = true
		ids = append(ids, b.ID)
	}
	slices.Sort(ids)
	metas := make([]paneProcess, len(ids))
	screens := make([]string, len(ids))
	for i, b := range ids {
		code, screen := r.rex("capture", "-s", id, "-b", b, "--trim", "--unwrap")
		if code != 0 {
			return scan{}, false
		}
		screens[i] = screen
		meta, ok := readJSON[paneProcess](r, "block", "call", "-s", id, "-b", b, "process")
		if !ok {
			return scan{}, false
		}
		metas[i] = meta
	}
	table := processes()
	h := sha256.New()
	encoder := json.NewEncoder(h)
	states := make([]string, len(ids))
	for i, id := range ids {
		state, proof := r.classify.pane(metas[i], table, screens[i])
		states[i] = state
		if err := encoder.Encode([]any{id, state, proof, screens[i]}); err != nil {
			return scan{}, false
		}
	}
	// 旧ハッシュを同一証跡と誤認しない。差し替え後は観測時間を改めて測る。
	return scan{states, "go1:" + hex.EncodeToString(h.Sum(nil)), screens}, true
}

func decide(states []string, fp string, old record, now float64) (bool, record) {
	if len(states) == 0 || slices.Contains(states, "running") {
		return false, record{}
	}
	limit := idleLimit
	if allEnded(states) {
		limit = endedGrace
	}
	if old.FP != fp || old.Since == nil || *old.Since > now {
		return false, record{fp, &now}
	}
	return now-*old.Since >= float64(limit), old
}

func allEnded(states []string) bool {
	return !slices.ContainsFunc(states, func(state string) bool { return state != "ended" })
}

func readState(path string) (map[string]record, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var old map[string]record
	if err := json.Unmarshal(raw, &old); err != nil {
		return nil, err
	}
	if old == nil {
		return nil, errors.New("state.json がオブジェクトではない")
	}
	return old, nil
}

func privateDir(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return info.IsDir() && info.Mode() == os.ModeDir|0700 && ok && int(st.Uid) == os.Geteuid()
}

func saveCapture(statePath, id string, screens []string) error {
	matches := sessionID.FindStringSubmatch(id)
	if matches == nil {
		return fmt.Errorf("不正なセッション ID")
	}
	dir := filepath.Join(filepath.Dir(statePath), "captures")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	pathInfo, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !privateDir(pathInfo) {
		return errors.New("画面の保存先は所有者専用の実ディレクトリでなければならない")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	opened, err := root.Stat(".")
	if err != nil {
		return err
	}
	if !os.SameFile(pathInfo, opened) || !privateDir(opened) {
		return errors.New("画面の保存先が変わった")
	}
	return writePrivate(root, matches[1]+".log", strings.Join(screens, "\n"))
}

func writePrivate(root *os.Root, name, body string) error {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmp := ".tmp-" + hex.EncodeToString(nonce[:])
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	_, writeErr := io.WriteString(f, body)
	if writeErr != nil {
		f.Close()
		return writeErr
	}
	syncErr := f.Sync()
	closeErr := f.Close()
	if syncErr != nil {
		return syncErr
	}
	if closeErr != nil {
		return closeErr
	}
	// rename は保存先の既存リンクをたどらない。ディレクトリを固定し、確認後のパス差し替えも避ける。
	return root.Rename(tmp, name)
}

func saveState(path string, state map[string]record) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	body, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return writePrivate(root, filepath.Base(path), string(body))
}

func (r reaper) run(dry, empty bool, stdout, stderr io.Writer) int {
	_, sessions, ok := r.inventory()
	if !ok {
		fmt.Fprintln(stdout, "rex-reap: Rex サーバーに届かない。何もしない")
		return 0
	}
	old, err := readState(r.statePath)
	if err != nil {
		fmt.Fprintf(stderr, "rex-reap: 状態を読めないので何もしない: %v\n", err)
		return 1
	}
	next := make(map[string]record)
	getTable := syncSnapshot(snapshot)
	for _, s := range sessions {
		if !sessionID.MatchString(s.ID) {
			continue
		}
		if empty {
			if fp := r.emptyFingerprint(s); fp != "" {
				kill, rec := decide([]string{"ended"}, fp, old[s.ID], r.now)
				if !kill {
					next[s.ID] = rec
				} else if r.hasLabel(s.ID, s.Label) && r.emptyFingerprint(s) == fp {
					if dry {
						fmt.Fprintf(stdout, "rex-reap: (dry-run) empty %s\n", s.ID)
					} else {
						code, _ := r.rex("kill", s.ID)
						fmt.Fprintf(stdout, "rex-reap: empty %s kill exit %d\n", s.ID, code)
					}
				}
				continue
			}
		}
		if !rexlabel.Managed(s.Label) {
			continue
		}
		// ラベルは所有権の証明ではなく、触ってよい範囲を絞る規約。
		if !r.hasLabel(s.ID, s.Label) {
			continue
		}
		first, ok := r.scan(s.ID, getTable)
		if !ok {
			continue
		}
		kill, rec := decide(first.states, first.fp, old[s.ID], r.now)
		if rec.FP != "" {
			next[s.ID] = rec
		}
		if !kill {
			continue
		}
		if !r.hasLabel(s.ID, s.Label) {
			delete(next, s.ID)
			continue
		}
		confirmed, ok := r.scan(s.ID, snapshot)
		if !ok || confirmed.fp != first.fp || !slices.Equal(confirmed.states, first.states) || !r.hasLabel(s.ID, s.Label) {
			delete(next, s.ID)
			continue
		}
		what := "放置された"
		if allEnded(first.states) {
			what = "終わった"
		}
		if dry {
			fmt.Fprintf(stdout, "rex-reap: (dry-run) %s %s %s を消す\n", what, s.Label, s.ID)
			continue
		}
		if err := saveCapture(r.statePath, s.ID, confirmed.screens); err != nil {
			fmt.Fprintf(stdout, "rex-reap: %s の画面を残せないので消さない: %v\n", s.Label, err)
			continue
		}
		if !r.hasLabel(s.ID, s.Label) {
			delete(next, s.ID)
			continue
		}
		code, _ := r.rex("kill", s.ID)
		if code == 0 {
			fmt.Fprintf(stdout, "rex-reap: %s %s %s を消した\n", what, s.Label, s.ID)
		} else {
			fmt.Fprintf(stdout, "rex-reap: %s を消せなかった (exit %d)\n", s.Label, code)
		}
		delete(next, s.ID)
	}
	if !dry {
		if err := saveState(r.statePath, next); err != nil {
			fmt.Fprintf(stderr, "rex-reap: 状態を保存できない: %v\n", err)
			return 1
		}
	}
	return 0
}

func syncSnapshot(fetch func() *processes) func() *processes {
	var table *processes
	return func() *processes {
		if table == nil {
			table = fetch()
		}
		return table
	}
}

// Run executes the CLI using Rex and ps from the current machine.
func Run(args []string, stdout, stderr io.Writer) int {
	home, err := paths.Home()
	if err != nil {
		fmt.Fprintf(stderr, "rex-reap: %v\n", err)
		return 1
	}
	path := findRex(home)
	if path == "" {
		fmt.Fprintln(stderr, "rex-reap: rex が見つからない")
		return 1
	}
	c := classifier{runtime.GOOS == "linux", readArgv, func() string {
		resolved, err := filepath.EvalSymlinks("/usr/bin/pager")
		if err != nil {
			return ""
		}
		return filepath.Base(resolved)
	}}
	statePath, err := paths.StateDir("rex-reap/state.json")
	if err != nil {
		fmt.Fprintf(stderr, "rex-reap: %v\n", err)
		return 1
	}
	r := reaper{path, statePath, float64(time.Now().UnixNano()) / 1e9, c}
	return r.run(slices.Contains(args, "--dry-run"), slices.Contains(args, "--empty"), stdout, stderr)
}

// Rex は最後のウィンドウが消えてもセッションを残すことがある。
// 欠落・null は空配列とは区別し、同名で作り直された場合も観測をやり直す。
func (r reaper) emptyFingerprint(s session) string {
	w, ok := readJSON[struct {
		session
		Revision int
		Windows  []json.RawMessage
	}](r, "window", "ls", "-s", s.ID, "--json")
	if !ok || w.session != s || w.Revision <= 0 || w.Windows == nil || len(w.Windows) != 0 {
		return ""
	}
	b, ok := readJSON[paneList](r, "block", "ls", "-s", s.ID, "--json")
	if !ok || b.Blocks == nil || len(b.Blocks) != 0 {
		return ""
	}
	return fmt.Sprintf("empty:%d:%s", w.Revision, s.Label)
}
