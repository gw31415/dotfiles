package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode"
)

// 1 回の呼び出しで済む道具。rex の CLI そのもの (rex 道具) でもできるが、
// 出力と終了コードを 1 回で受け取ることと、画像を画像のまま見ることは CLI だけではできない。

const maxFile = 8 << 20

func (r *relay) rexExtraTools() []tool {
	server := prop("string", "Host label from `rex hosts` (e.g. mac, oci) or a server address.")
	return []tool{
		{
			name:        "rex_exec",
			description: "Run a shell command (sh -c) on a tailnet host through Rex and return its terminal output and exit status. It runs in a new session, or, with session, in a new tab of a session you already opened for this work. The session or tab is closed as soon as the command and anything it left running (& or nohup jobs) have ended; until then its terminal reports working, which keeps a Mac awake. A host set up for waking (the Mac) is woken first if it is asleep. If it outlives timeout_seconds (max 45) the call returns early and says how to read the running terminal with the rex tool; when the command ends the terminal is closed and its output saved at the path returned on that host (read it with rex_file_read).",
			schema: schema([]string{"server", "command"}, map[string]any{
				"server":          server,
				"command":         prop("string", "Shell command, run with sh -c in the login environment."),
				"cwd":             prop("string", "Working directory (default: home)."),
				"label":           prop("string", "Name of the new session, or of the tab with session. Use rei-1a2b-pi-apply for Ray / ChatGPT or claude-1a2b-pi-apply for Claude. Omit for a neutral rex-exec-<random> label."),
				"title":           prop("string", "Short public-facing task or current step for people watching the terminal, e.g. 登録画面のテスト. Never include commands, paths, credentials or private data."),
				"session":         prop("string", "An existing session (label or ID) to run in as a new tab, instead of opening a session. The session itself is left open."),
				"timeout_seconds": prop("number", "How long to wait for it to finish (default 30, max 45)."),
			}),
			run: r.rexExec,
		},
		{
			name:        "rex_file_read",
			description: "Read a file on a tailnet host that runs Rex (copied with rex cp). Images come back as images, everything else as text. Paths are relative to the home directory unless absolute.",
			schema:      schema([]string{"server", "path"}, map[string]any{"server": server, "path": prop("string", "Path on that host.")}),
			run:         r.rexFileRead,
		},
		{
			name:        "rex_file_write",
			description: "Write a file on a tailnet host that runs Rex, from text or base64 (copied with rex cp; the directory must exist).",
			schema: schema([]string{"server", "path"}, map[string]any{
				"server": server,
				"path":   prop("string", "Path on that host."),
				"text":   prop("string", "Content as text."),
				"base64": prop("string", "Content as base64 (instead of text)."),
			}),
			run: r.rexFileWrite,
		},
	}
}

// rexRun runs `rex -S server argv...` through the relay node and returns the exit status and combined output.
func (r *relay) rexRun(ctx context.Context, server, stdin string, argv ...string) (int, string, error) {
	cmd, err := r.rexCmd(ctx, append([]string{"-S", server, "--color", "never"}, argv...)...)
	if err != nil {
		return 0, "", err
	}
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err = cmd.Run()
	var ee *exec.ExitError
	switch {
	case ctx.Err() != nil:
		return 0, out.String(), errors.New("rex did not finish in time")
	case errors.As(err, &ee):
		return ee.ExitCode(), out.String(), nil
	case err != nil:
		return 0, out.String(), err
	}
	return 0, out.String(), nil
}

func (r *relay) rexOK(ctx context.Context, server string, argv ...string) (string, error) {
	code, out, err := r.rexRun(ctx, server, "", argv...)
	if err == nil && code != 0 {
		err = fmt.Errorf("rex %s: exit %d: %s", argv[0], code, strings.TrimSpace(out))
	}
	return out, err
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// execTerm is the terminal rex_exec ran its command in: a session of its own,
// or a tab (window) it opened in a session the caller already has.
type execTerm struct {
	server  string
	session string // session ID or label
	window  string // set when the command runs in a tab of an existing session
	block   string
	label   string
	heading string
}

func (t execTerm) capture() []string {
	argv := []string{"capture", "-s", t.session, "--trim", "--unwrap"}
	switch {
	case t.block != "":
		argv = append(argv, "-b", t.block)
	case t.window != "":
		argv = append(argv, "-w", t.window)
	}
	return argv
}

// remove closes the tab, or kills the session when rex_exec made it.
func (t execTerm) remove() []string {
	if t.window != "" {
		return []string{"window", "close", "-s", t.session, t.window}
	}
	return []string{"kill", t.session}
}

// 途中で別のタブやペインを開いた場合、作成したブロックだけを閉じる。
// 作成応答に ID がないときは、ラベルを根拠に削除しない。
func (t execTerm) closeArgs(list string) []string {
	var current struct {
		Blocks []struct {
			Block  string `json:"block_id"`
			Window string `json:"window_id"`
		} `json:"blocks"`
	}
	if !strings.HasPrefix(t.block, "block:") || json.Unmarshal([]byte(list), &current) != nil {
		return nil
	}
	var owned bool
	count := 0
	for _, b := range current.Blocks {
		if b.Block == "" || b.Window == "" {
			return nil
		}
		if t.window != "" && b.Window != t.window {
			continue
		}
		count++
		if b.Block == t.block {
			owned = true
		}
	}
	if !owned {
		return nil
	}
	if count > 1 {
		return []string{"block", "close", "-s", t.session, t.block}
	}
	if t.window == "" && !strings.HasPrefix(t.session, "session:") {
		return nil
	}
	return t.remove()
}

func (r *relay) closeCreated(ctx context.Context, t execTerm) bool {
	out, err := r.rexOK(ctx, t.server, "block", "ls", "-s", t.session, "--json")
	if err != nil {
		return false
	}
	args := t.closeArgs(out)
	if len(args) == 0 {
		return false
	}
	_, err = r.rexOK(ctx, t.server, args...)
	return err == nil
}

// readLater tells the caller how to read the terminal while it still runs.
func (t execTerm) readLater() string {
	return "capture " + strings.Join(t.capture()[1:], " ")
}

// rexExec starts the command in a fresh session, or in a new tab of the
// session the caller names, and waits for an exit marker on the terminal,
// because Rex gives back a screen, not a process result. The session or tab
// is removed as soon as the command ends, also after the call has returned.
func (r *relay) rexExec(ctx context.Context, a args) ([]content, error) {
	server, err := a.need("server")
	if err != nil {
		return nil, err
	}
	command, err := a.need("command")
	if err != nil {
		return nil, err
	}
	wait := 30.0
	if v, ok := a["timeout_seconds"].(float64); ok {
		wait = v
	}
	wait = max(1, min(wait, 45))
	label := a.str("label")
	if label == "" {
		label = "rex-exec-" + randHex(8)
	}
	into := a.str("session")
	if into == "" {
		if err := checkSessionName(label); err != nil {
			return nil, err
		}
	}
	if err := r.ensureAwake(ctx, server); err != nil {
		return nil, err
	}
	marker := "__relay_exit_" + randHex(4)
	title := taskTitle(a.str("title"), label)
	script := execScript(marker, title)
	argv := []string{"new", label, "--json", "--keep-open", "--window", title}
	if into != "" {
		argv = []string{"window", "new", "-s", into, label, "--json", "--keep-open", "--focus=false"}
	}
	if cwd := a.str("cwd"); cwd != "" {
		argv = append(argv, "--cwd", cwd)
	}
	argv = append(argv, "--", "sh", "-c", script, "sh", command, title)
	created, err := r.rexOK(ctx, server, argv...)
	if err != nil {
		return nil, err
	}
	t := parseCreated(server, label, into, created)
	t.heading = title
	// From here on the terminal exists, so every way out of this call either
	// removes it or leaves it to the reaper. A call the client cancels (it
	// stopped waiting, or the portal gave up) would otherwise leave it behind.
	logPath := r.resultPath(server, label, marker)
	reap := func() { go r.reapWhenDone(t, marker, logPath) }
	deadline := time.Now().Add(time.Duration(wait * float64(time.Second)))
	for {
		code, out, err := r.rexRun(ctx, server, "", t.capture()...)
		out = t.commandOutput(out, marker)
		if err != nil {
			reap()
			return nil, err
		}
		if result, ok := exitResult(out, marker); code == 0 && ok {
			if n := leftBehind(out, marker); n > 0 {
				// The terminal stays (and keeps reporting working) until they end; then the reaper closes it.
				reap()
				return text(clip(result) + fmt.Sprintf("\n[%d process(es) it started are still running; the terminal stays open and keeps the host awake until they end, then it is closed and its output saved to %s on %s (read it with rex_file_read)]", n, logPath, server)), nil
			}
			r.removeOrReap(ctx, t, marker, logPath)
			return text(clip(result)), nil
		}
		if !time.Now().Before(deadline) {
			reap()
			what := "session " + label
			if t.window != "" {
				what = "tab " + label + " of session " + into
			}
			return text(clip(strings.ToValidUTF8(out, "�")) + "\n[still running in " + what + ": read it with the rex tool (" + t.readLater() + "). When it ends, the " + strings.Fields(what)[0] + " is closed and its output saved to " + logPath + " on " + server + " (read it with rex_file_read)]"), nil
		}
		select {
		case <-ctx.Done():
			reap()
			return nil, ctx.Err()
		case <-time.After(300 * time.Millisecond):
		}
	}
}

// parseCreated reads the JSON that `rex new` or `rex window new` printed.
func parseCreated(server, label, into, created string) execTerm {
	var made struct {
		SessionID string   `json:"session_id"`
		WindowID  string   `json:"window_id"`
		BlockIDs  []string `json:"block_ids"`
		Windows   []struct {
			BlockIDs []string `json:"block_ids"`
		} `json:"initial_windows"`
	}
	json.Unmarshal([]byte(created), &made)
	t := execTerm{server: server, label: label, session: made.SessionID}
	if into != "" {
		t.session, t.window = into, made.WindowID
		if t.window == "" {
			t.window = label
		}
	}
	if t.session == "" {
		t.session = label
	}
	if len(made.BlockIDs) > 0 {
		t.block = made.BlockIDs[0]
	} else if len(made.Windows) > 0 && len(made.Windows[0].BlockIDs) > 0 {
		t.block = made.Windows[0].BlockIDs[0]
	}
	return t
}

// exitResult cuts the screen at the exit marker that rex_exec's script prints
// and appends the status, or reports false while the marker has not appeared.
func exitResult(screen, marker string) (string, bool) {
	i := strings.LastIndex(screen, marker+":")
	if i < 0 {
		return "", false
	}
	rest := screen[i+len(marker)+1:]
	line, after, _ := strings.Cut(rest, "\n")
	status := "?"
	if f := strings.Fields(line); len(f) > 0 {
		status = f[0]
	}
	// What the processes left behind printed after the marker is kept, ahead of the status.
	out := strings.TrimRight(screen[:i], "\n")
	if after = strings.Trim(after, "\n"); after != "" {
		out += "\n" + after
	}
	return strings.ToValidUTF8(out, "�") + "\n[exit " + status + "]", true
}

// leftBehind reads how many processes the command left running when it
// exited (the bg= field execScript prints after the status).
func leftBehind(screen, marker string) int {
	i := strings.LastIndex(screen, marker+":")
	if i < 0 {
		return 0
	}
	line, _, _ := strings.Cut(screen[i:], "\n")
	for _, f := range strings.Fields(line) {
		if v, ok := strings.CutPrefix(f, "bg="); ok {
			var n int
			fmt.Sscan(v, &n)
			return n
		}
	}
	return 0
}

// コマンドや環境変数から見出しを作らない。タイトルは端末に公開する短い一行だけ。
func taskTitle(title, label string) string {
	if title == "" {
		if strings.HasPrefix(label, "rex-exec-") {
			return "コマンド"
		}
		parts := strings.SplitN(label, "-", 3)
		if len(parts) == 3 && (parts[0] == "rei" || parts[0] == "claude") && len(parts[1]) == 4 {
			label = parts[2]
		}
		title = strings.ReplaceAll(label, "-", " ")
	}
	title = strings.TrimSpace(title)
	if title == "" || len([]rune(title)) > 48 {
		return "コマンド"
	}
	for _, c := range title {
		if !unicode.IsLetter(c) && !unicode.IsDigit(c) && !strings.ContainsRune(" _-・（）。、()", c) {
			return "コマンド"
		}
	}
	return title
}

// 端末の案内は、実出力と引き離せる位置にあるものだけを除く。
func (t execTerm) commandOutput(out, marker string) string {
	if t.heading == "" {
		return out
	}
	first := "▶ 実行中　" + t.heading
	if out == first {
		return ""
	}
	out = strings.TrimPrefix(out, first+"\n")
	if i := strings.LastIndex(out, marker+":"); i >= 0 {
		for _, tag := range []string{"完了", "エラー終了", "子プロセスの終了待ち"} {
			if prefix, ok := strings.CutSuffix(out[:i], "\n"+tag+"  "); ok {
				return prefix + "\n" + out[i:]
			}
		}
	}
	return out
}

// execScript is the sh script rex_exec runs the command ($1) in. It is what
// keeps a Mac awake for exactly as long as the command's work lives
// (proof/ shows it, and lists what it assumes):
//
//  1. Before anything else it reports OSC 7501 state=working on its terminal,
//     as its own record (id relay-<marker>), so a program in the command that
//     reports its own status cannot overwrite it. rex-dopa-monitor holds dopa
//     (SleepDisabled) while any record is working, and Rex drops the record
//     when this sh exits.
//  2. If dotops is on the host, it asks it whether the command would drive an
//     iOS simulator around simlock's queue, and refuses it (exit 126) if so
//     (guard.go). It asks there because the scripts a command calls are there.
//  3. On a Mac (pmset exists) it waits until rex-dopa-monitor, alive, lists
//     that id in its ack file, which it does only while it holds dopa; it
//     refuses to run the command (exit 125) if that is not seen within 10 s.
//  4. It runs the command in its own sh, so an exit in it still reaches the
//     marker, and prints the marker with the status and the number of
//     processes left behind: those in this sh's process group or on its
//     terminal (a command's & and nohup jobs).
//  5. It stays, its record still working, until those processes are gone,
//     then reports idle and exits.
//
// Processes that leave the process group and the terminal (setsid, a
// daemon's double fork, launchctl, open) are not followed.
func execScript(marker, title string) string {
	status := base64.StdEncoding.EncodeToString([]byte(title))
	id := "relay-" + strings.TrimPrefix(marker, "__relay_exit_")
	return `p=$$; t=$(tty 2>/dev/null); t=${t#/dev/}
printf '\033]7501;state=working:id=` + id + `:title=` + status + `:msg=` + status + `\007'
g="$HOME/` + guardPath + `"
if [ -x "$g" ]; then
  m=$(printf '%s\n' "$1" | "$g" simlock-guard --check 2>/dev/null)
  if [ "$?" -eq 3 ]; then
    printf '\n[relay: %s]\n' "$m"
    printf '\n` + marker + `:126 bg=0\n'
    exit 126
  fi
fi
if command -v pmset >/dev/null 2>&1; then
  a="$HOME/Library/Caches/rex-dopa-monitor/working"
  n=0
  until { read -r mp <"$a" && kill -0 "${mp#pid }" && grep -qxF '` + id + `' "$a"; } 2>/dev/null; do
    n=$((n+1))
    if [ "$n" -ge 100 ]; then
      printf '\n[relay: rex-dopa-monitor did not confirm that it holds the Mac awake for this command, so the command was not run]\n'
      printf '\n` + marker + `:125 bg=0\n'
      exit 125
    fi
    sleep 0.1
  done
fi
# PTY があっても、対話しない依頼を既定の pager で止めない。
printf '▶ 実行中　%s\n' "$2"
if [ -x "$HOME/.config/mise/files/agent-space" ] && grep -q "^def lease(" "$HOME/.config/mise/files/agent-space"; then
  if d=$("$HOME/.config/mise/files/agent-space" lease "$$"); then
    export TMPDIR="$d" TMP="$d" TEMP="$d" AGENT_SCRATCH="$d"
    if [ -x "$HOME/.config/mise/files/agent-bin/mktemp" ] && [ "$(uname)" = Darwin ]; then export PATH="$HOME/.config/mise/files/agent-bin:$PATH"; fi
  else
    printf "\n[relay: temporary directory unavailable]\n" >&2
  fi
fi
GIT_PAGER=cat PAGER=cat sh -c "$1"; s=$?
f=$(mktemp "${TMPDIR:-/tmp}/relay-left.XXXXXX")
left() {
  ps -A -o pid= -o pgid= -o tty= >"$f" 2>/dev/null & q=$!; wait "$q"
  n=$(awk -v p="$p" -v q="$q" -v t="$t" '$1!=p && $1!=q && ($2==p || (t!="" && t!="?" && $3==t)) {c++} END {print c+0}' "$f")
}
left
tag=完了
if [ "$s" -ne 0 ]; then tag=エラー終了; fi
if [ "$n" -gt 0 ]; then tag=子プロセスの終了待ち; fi
printf '\n%s  ` + marker + `:%s bg=%s\n' "$tag" "$s" "$n"
while [ "$n" -gt 0 ]; do sleep 5; left; done
rm -f "$f"
printf '\033]7501;state=idle:id=` + id + `\007'
`
}

// reapLog is where a reaped session's output is kept on its host.
func reapLog(label string) string {
	safe := strings.Map(func(c rune) rune {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '.' {
			return c
		}
		return '_'
	}, label)
	return "/tmp/rex_exec-" + strings.TrimLeft(safe, ".") + ".log"
}

// reapFor bounds how long the relay watches a session that rex_exec returned
// from early; one still running after that, and every one a restart of the
// relay dropped, is left to rex-reap (dotops rex-reap on each Rex host).
const reapFor = 12 * time.Hour

// reapWhenDone removes a session or tab that rex_exec stopped waiting for as
// soon as its command ends, so a finished command does not stay behind as an
// exited pane. The output is first saved to logPath on that host, since the
// terminal that held it is gone. It stops early when the terminal disappears.
func (r *relay) reapWhenDone(t execTerm, marker, logPath string) {
	ctx, cancel := context.WithTimeout(context.Background(), reapFor)
	defer cancel()
	for ctx.Err() == nil {
		if t.block != "" {
			// rex wait returns when the terminal's child exits, even with --keep-open.
			r.rexRun(ctx, t.server, "", "wait", "-s", t.session, t.block)
		}
		code, out, err := r.rexRun(ctx, t.server, "", t.capture()...)
		out = t.commandOutput(out, marker)
		switch {
		case err != nil && ctx.Err() != nil:
			return
		case err == nil && code != 0:
			// capture also fails when the host cannot be reached (a Mac that went
			// to sleep once the work ended), so stop only when it is really gone.
			if r.termGone(ctx, t) {
				return
			}
		case err == nil:
			result, ok := exitResult(out, marker)
			if !ok {
				result, ok = r.exitedWithout(ctx, t, out)
			} else if leftBehind(out, marker) > 0 {
				// wait は切断でも返る。マーカーの後に残った子が終了した証拠が要る。
				_, ok = r.exitedWithout(ctx, t, out)
			}
			if ok {
				if err := r.saveOnHost(ctx, t.server, logPath, result); err != nil {
					fmt.Fprintf(os.Stderr, "rex_exec: keeping %s on %s for now, its output could not be saved: %v\n", t.label, t.server, err)
					break
				}
				if r.closeCreated(ctx, t) || r.termGone(ctx, t) {
					return
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Second):
		}
	}
}

// removeOrReap removes the terminal of a command that has ended. When that
// does not get through (the call was cancelled, or a Mac went to sleep as soon
// as the work ended), the reaper keeps trying instead of leaving it behind.
func (r *relay) removeOrReap(ctx context.Context, t execTerm, marker, logPath string) {
	if r.closeCreated(ctx, t) {
		return
	}
	go r.reapWhenDone(t, marker, logPath)
}

// termGone reports whether the session (or, for a tab, the tab) no longer
// exists. It is false whenever the host does not answer.
func (r *relay) termGone(ctx context.Context, t execTerm) bool {
	code, out, err := r.rexRun(ctx, t.server, "", "ls", "--json")
	if err != nil || code != 0 {
		return false
	}
	var ls struct {
		Sessions []struct {
			ID    string `json:"session_id"`
			Label string `json:"label"`
		} `json:"sessions"`
	}
	if json.Unmarshal([]byte(out), &ls) != nil {
		return false
	}
	found := false
	for _, s := range ls.Sessions {
		if s.ID == t.session || s.Label == t.session {
			found = true
		}
	}
	if !found || t.window == "" {
		return !found
	}
	code, out, err = r.rexRun(ctx, t.server, "", "session", "inspect", t.session, "--json")
	if err != nil || code != 0 {
		return false
	}
	var si struct {
		Windows []struct {
			ID    string `json:"window_id"`
			Label string `json:"label"`
		} `json:"windows"`
	}
	if json.Unmarshal([]byte(out), &si) != nil {
		return false
	}
	for _, w := range si.Windows {
		if w.ID == t.window || w.Label == t.window {
			return false
		}
	}
	return true
}

// exitedWithout reports a terminal whose command ended without printing the
// marker (killed, or the Rex server restarted), from the block's last exit.
func (r *relay) exitedWithout(ctx context.Context, t execTerm, screen string) (string, bool) {
	if t.block == "" {
		return "", false
	}
	code, out, err := r.rexRun(ctx, t.server, "", "block", "call", "-s", t.session, "-b", t.block, "process")
	if err != nil || code != 0 {
		return "", false
	}
	var p struct {
		LastExit *struct {
			ExitCode *int `json:"exit_code"`
		} `json:"last_exit"`
	}
	if json.Unmarshal([]byte(out), &p) != nil || p.LastExit == nil {
		return "", false
	}
	status := "?"
	if p.LastExit.ExitCode != nil {
		status = fmt.Sprint(*p.LastExit.ExitCode)
	}
	return strings.TrimRight(strings.ToValidUTF8(screen, "�"), "\n") + "\n[exit " + status + "]", true
}

// 同じホストの結果まで rex cp で送り返すと、/tmp の転送用予約領域だけで後始末が止まる。
func (r *relay) saveOnHost(ctx context.Context, server, path, text string) error {
	if r.localRex != "" && server == r.localRex {
		return saveLocalResult(path, text)
	}
	dir, err := os.MkdirTemp("", "relay-reap-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	local := filepath.Join(dir, filepath.Base(path))
	if err := os.WriteFile(local, []byte(text+"\n"), 0o600); err != nil {
		return err
	}
	_, err = r.rexOK(ctx, server, "cp", local, ":"+path)
	return err
}

func (r *relay) rexFileRead(ctx context.Context, a args) ([]content, error) {
	server, err := a.need("server")
	if err != nil {
		return nil, err
	}
	if err := r.ensureAwake(ctx, server); err != nil {
		return nil, err
	}
	p, err := a.need("path")
	if err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp("", "relay-read-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	if _, err := r.rexOK(ctx, server, "cp", ":"+p, dir+"/"); err != nil {
		return nil, err
	}
	local := filepath.Join(dir, filepath.Base(p))
	st, err := os.Stat(local)
	if err != nil {
		return nil, err
	}
	if st.IsDir() {
		return nil, fmt.Errorf("%s is a directory", p)
	}
	if st.Size() > maxFile {
		return nil, fmt.Errorf("%s is %d bytes; at most %d are read", p, st.Size(), maxFile)
	}
	data, err := os.ReadFile(local)
	if err != nil {
		return nil, err
	}
	if mt := mime.TypeByExtension(strings.ToLower(filepath.Ext(p))); strings.HasPrefix(mt, "image/") {
		mt, _, _ = strings.Cut(mt, ";")
		return []content{{"type": "image", "data": base64.StdEncoding.EncodeToString(data), "mimeType": mt}}, nil
	}
	return text(clip(strings.ToValidUTF8(string(data), "�"))), nil
}

func (r *relay) rexFileWrite(ctx context.Context, a args) ([]content, error) {
	server, err := a.need("server")
	if err != nil {
		return nil, err
	}
	if err := r.ensureAwake(ctx, server); err != nil {
		return nil, err
	}
	p, err := a.need("path")
	if err != nil {
		return nil, err
	}
	data := []byte(a.str("text"))
	if b64, ok := a["base64"].(string); ok && b64 != "" {
		if data, err = base64.StdEncoding.DecodeString(b64); err != nil {
			return nil, err
		}
	}
	dir, err := os.MkdirTemp("", "relay-write-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	local := filepath.Join(dir, filepath.Base(p))
	if err := os.WriteFile(local, data, 0o644); err != nil {
		return nil, err
	}
	if _, err := r.rexOK(ctx, server, "cp", local, ":"+p); err != nil {
		return nil, err
	}
	return text(fmt.Sprintf("wrote %d bytes to %s:%s", len(data), server, p)), nil
}
