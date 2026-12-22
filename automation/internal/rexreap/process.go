package rexreap

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

var psStarted = regexp.MustCompile("^[A-Za-z]{3} [A-Za-z]{3} [0-9]{1,2} [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$")
var psStat = regexp.MustCompile("^[A-Z][A-Za-z+<>N]*$")
var singleCommand = regexp.MustCompile("^[A-Za-z0-9_./:@=,%+ \t-]+$")

const fishPrompt = "( 'u') =3"

type process struct {
	PID, Parent                    int
	Stat, TTY, Started, Name, Args string
}

type processes struct {
	byPID    map[int]process
	byParent map[int][]process
	byTTY    map[string]int
}

type identity struct {
	PID  int
	Name string
}

type paneProcess struct {
	Child, Foreground identity
	LastExit          map[string]any `json:"last_exit"`
}

func parseProcesses(raw string) *processes {
	if raw == "" {
		return nil
	}
	t := &processes{map[int]process{}, map[int][]process{}, map[string]int{}}
	for row := range strings.SplitSeq(strings.TrimSuffix(raw, "\n"), "\n") {
		rest := row
		var fields [10]string
		for i := range fields {
			rest = strings.TrimLeftFunc(rest, unicode.IsSpace)
			sep := strings.IndexFunc(rest, unicode.IsSpace)
			if sep < 0 {
				fields[i], rest = rest, ""
			} else {
				fields[i], rest = rest[:sep], rest[sep:]
			}
			if fields[i] == "" {
				return nil
			}
		}
		pid, errPID := strconv.Atoi(fields[0])
		ppid, errPPID := strconv.Atoi(fields[1])
		started := strings.Join(fields[4:9], " ")
		if errPID != nil || pid <= 0 || errPPID != nil || ppid < 0 || !decimal(fields[0]) || !decimal(fields[1]) || !psStarted.MatchString(started) || !psStat.MatchString(fields[2]) {
			return nil
		}
		if _, found := t.byPID[pid]; found {
			return nil
		}
		p := process{pid, ppid, fields[2], fields[3], started, fields[9], strings.TrimLeftFunc(rest, unicode.IsSpace)}
		t.byPID[pid] = p
		t.byParent[ppid] = append(t.byParent[ppid], p)
		t.byTTY[p.TTY]++
	}
	return t
}

func decimal(text string) bool {
	return text != "" && strings.IndexFunc(text, func(r rune) bool { return r < '0' || r > '9' }) < 0
}

func executableName(name string) string { return strings.TrimLeft(filepath.Base(name), "-") }

func (t *processes) match(meta identity) (process, bool) {
	p, ok := t.byPID[meta.PID]
	name := executableName(meta.Name)
	return p, ok && (p.Name == name || p.Name == "sh" && name == "dash" || p.Name == "dash" && name == "sh")
}

func (t *processes) chain(meta paneProcess) ([]process, int) {
	if t == nil {
		return nil, -1
	}
	root, rootOK := t.match(meta.Child)
	fg, fgOK := t.match(meta.Foreground)
	if !rootOK || !fgOK || member(root.TTY, "", "-", "?", "??") {
		return nil, -1
	}
	chain, foreground := []process{}, -1
	seen := make(map[int]bool)
	for p := root; ; {
		if len(chain) >= 16 || seen[p.PID] || p.TTY != root.TTY || !strings.HasPrefix(p.Stat, "S") {
			return nil, -1
		}
		seen[p.PID] = true
		if p.PID == fg.PID {
			foreground = len(chain)
		}
		chain = append(chain, p)
		switch children := t.byParent[p.PID]; len(children) {
		case 0:
			if foreground < 0 || len(chain) != t.byTTY[root.TTY] {
				return nil, -1
			}
			return chain, foreground
		case 1:
			p = children[0]
		default:
			return nil, -1
		}
	}
}

func member(word string, set ...string) bool { return slices.Contains(set, word) }

func readArgv(p process) []string {
	if runtime.GOOS != "linux" {
		return strings.Fields(p.Args)
	}
	f, err := os.Open(fmt.Sprintf("/proc/%d/cmdline", p.PID))
	if err != nil {
		return nil
	}
	defer f.Close()
	const max = 8192
	body, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil || len(body) == 0 || len(body) > max || body[len(body)-1] != 0 {
		return nil
	}
	words := strings.Split(string(body[:len(body)-1]), "\x00")
	if strings.Join(words, " ") != p.Args {
		return nil
	}
	return words
}

type classifier struct {
	linux            bool
	argv             func(process) []string
	pagerAlternative func() string
}

func (c classifier) readOnly(p process) bool {
	words := c.argv(p)
	if len(words) == 0 || executableName(words[0]) != p.Name {
		return false
	}
	words = words[1:]
	switch p.Name {
	case "git":
		for len(words) > 0 {
			if words[0] == "-C" && c.linux && len(words) >= 2 {
				words = words[2:]
			} else if member(words[0], "-p", "--paginate", "--no-optional-locks") {
				words = words[1:]
			} else {
				break
			}
		}
		if len(words) == 0 || !member(words[0], "show", "log", "diff", "grep") {
			return false
		}
		return !slices.ContainsFunc(words[1:], func(w string) bool { return strings.HasPrefix(w, "--o") || w == "--ext-diff" })
	case "systemctl":
		return len(words) > 0 && member(words[0], "list-timers", "list-units", "list-unit-files", "show", "status")
	}
	return false
}

func (c classifier) pager(p process) bool {
	if member(p.Name, "hunk", "less", "more", "most") {
		return true
	}
	words := strings.Fields(p.Args)
	return p.Name == "pager" && len(words) > 0 && member(words[0], "pager", "/usr/bin/pager") &&
		member(c.pagerAlternative(), "hunk", "less", "more", "most")
}

func shell(name string) bool   { return member(name, "fish", "zsh", "bash") }
func wrapper(name string) bool { return shell(name) || member(name, "sh", "dash") }

func pagerWrapper(p process) bool {
	words := strings.Fields(p.Args)
	if len(words) < 3 || !wrapper(executableName(words[0])) || words[1] != "-c" {
		return false
	}
	for _, command := range [][]string{{"hunk"}, {"hunk", "pager"}, {"less"}, {"more"}, {"most"}, {"pager"}} {
		if slices.Equal(words[2:], command) || (len(words[2:]) == 2*len(command) &&
			slices.Equal(words[2:2+len(command)], command) && slices.Equal(words[2+len(command):], command)) {
			return true
		}
	}
	return false
}

func interactive(p process) bool {
	words := strings.Fields(p.Args)
	return len(words) > 0 && executableName(words[0]) == p.Name &&
		!slices.ContainsFunc(words[1:], func(w string) bool { return !member(w, "-i", "-l", "--interactive", "--login") })
}

func (c classifier) finishesAfterPager(prefix []process, producer process) bool {
	if !slices.ContainsFunc(prefix, func(p process) bool { return !interactive(p) }) {
		return true
	}
	// ps では非対話シェルの後続コマンドを除外できない。Linux の実 argv が単独の処理を証明した場合だけ通す。
	if !c.linux || len(prefix) != 1 {
		return false
	}
	w := c.argv(prefix[0])
	if len(w) != 3 || w[1] != "-c" || !singleCommand.MatchString(w[2]) {
		return false
	}
	args := c.argv(producer)
	return len(args) > 0 && slices.Equal(strings.Fields(w[2]), args)
}

func (c classifier) pagerChain(chain []process, foreground int) bool {
	if slices.ContainsFunc(chain[foreground:], func(p process) bool { return !strings.Contains(p.Stat, "+") }) {
		return false
	}
	allPagers := func(items []process) bool {
		return !slices.ContainsFunc(items, func(p process) bool { return !c.pager(p) })
	}
	if c.pager(chain[0]) {
		return c.pager(chain[foreground]) && allPagers(chain)
	}
	i := 0
	for i < len(chain) && wrapper(chain[i].Name) {
		i++
	}
	if i == len(chain) || !c.finishesAfterPager(chain[:i], chain[i]) {
		return false
	}
	if !c.readOnly(chain[i]) {
		return c.pager(chain[foreground]) && allPagers(chain[i:])
	}
	i++
	for i < len(chain) && wrapper(chain[i].Name) {
		if !pagerWrapper(chain[i]) {
			return false
		}
		i++
	}
	return i < len(chain) && allPagers(chain[i:])
}

func (c classifier) pane(meta paneProcess, table *processes, screen string) (string, any) {
	if len(meta.LastExit) > 0 {
		return "ended", meta.LastExit
	}
	chain, foreground := table.chain(meta)
	if len(chain) == 0 {
		return "running", nil
	}
	if c.pagerChain(chain, foreground) {
		return "pager", chain
	}
	fg := chain[foreground]
	if shell(fg.Name) && interactive(fg) {
		trimmed := strings.TrimRightFunc(screen, unicode.IsSpace)
		tail := trimmed[strings.LastIndex(trimmed, "\n")+1:]
		if len(chain) == 1 && (isFishPrompt(tail) || slices.ContainsFunc([]string{"$", "#", "%", "❯"}, func(s string) bool { return strings.HasSuffix(tail, s) })) {
			return "prompt", chain
		}
		if len(chain) == 2 && chain[0].Name == "login" && foreground == 1 && fg.Name == "fish" && isFishPrompt(tail) {
			return "prompt", chain
		}
	}
	return "running", nil
}

// Both faces from __fish_prompt_face indicate an empty input line.
func isFishPrompt(line string) bool {
	return line == fishPrompt || line == "(´-_-) =3"
}
