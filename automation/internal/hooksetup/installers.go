package hooksetup

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"

	"github.com/gw31415/dotfiles/automation/internal/paths"
)

const mekikiRelative = ".local/share/mise/installs/github-sahenjp-mekiki/latest/mekiki"
const mekikiCommand = "$HOME/" + mekikiRelative + " hook --format claude-code"

type handler struct {
	Type    string `json:"type"`
	Command string `json:"command"`
}
type hookGroup struct {
	Matcher string            `json:"matcher"`
	Hooks   []json.RawMessage `json:"hooks"`
}

func managedMekiki(raw json.RawMessage) (exact, custom bool) {
	doc, err := parseObject(raw)
	if err != nil {
		return false, false
	}
	var group hookGroup
	if json.Unmarshal(doc["matcher"], &group.Matcher) != nil || group.Matcher != "Bash" ||
		json.Unmarshal(doc["hooks"], &group.Hooks) != nil {
		return false, false
	}
	for _, rawHook := range group.Hooks {
		hook, err := parseObject(rawHook)
		if err != nil {
			continue
		}
		var fields handler
		if json.Unmarshal(hook["type"], &fields.Type) != nil || json.Unmarshal(hook["command"], &fields.Command) != nil ||
			fields != (handler{"command", mekikiCommand}) {
			continue
		}
		if len(doc) == 2 && len(group.Hooks) == 1 && len(hook) == 2 {
			return true, false
		}
		return false, true
	}
	return false, false
}

func configureMekiki(doc object) (bool, error) {
	hooks, err := parseObject(doc["hooks"])
	if err != nil {
		return false, err
	}
	var groups []json.RawMessage
	if raw, ok := hooks["PreToolUse"]; ok {
		if err := json.Unmarshal(raw, &groups); err != nil || groups == nil {
			return false, errors.New("PreToolUse must be an array")
		}
	}

	kept := make([]json.RawMessage, 0, len(groups)+1)
	found := false
	for _, group := range groups {
		exact, custom := managedMekiki(group)
		if custom {
			// Leave user-supplied matcher groups with extra handlers or options as authored.
			return false, nil
		}
		if exact && found {
			continue
		}
		kept = append(kept, group)
		found = found || exact
	}
	if !found {
		cmd, err := json.Marshal(handler{"command", mekikiCommand})
		if err != nil {
			return false, err
		}
		want, err := json.Marshal(hookGroup{"Bash", []json.RawMessage{cmd}})
		if err != nil {
			return false, err
		}
		kept = append(kept, want)
	}
	if len(kept) == len(groups) {
		return false, nil
	}
	hooks["PreToolUse"], err = json.Marshal(kept)
	if err != nil {
		return false, err
	}
	doc["hooks"], err = json.Marshal(hooks)
	return err == nil, err
}

func configureSandbox(doc object) (bool, error) {
	sandbox, err := parseObject(doc["sandbox"])
	if err != nil {
		return false, err
	}
	if _, exists := sandbox["allowNewRepositories"]; exists {
		return false, nil
	}
	// This is the existing Mac-only opt-in, not a change to sandbox activation or other permissions.
	sandbox["allowNewRepositories"] = json.RawMessage("true")
	doc["sandbox"], err = json.Marshal(sandbox)
	return err == nil, err
}

func installHome() (string, error) {
	home, err := paths.Home()
	if err != nil {
		return "", err
	}
	return home, nil
}

// timedHook is a group with one command handler, as Claude Code writes it.
type timedHook struct {
	Matcher string         `json:"matcher,omitempty"`
	Hooks   []timedHandler `json:"hooks"`
}
type timedHandler struct {
	Type    string `json:"type"`
	Command string `json:"command"`
	Timeout int    `json:"timeout"`
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func sameJSON(left, right []byte) bool {
	var l, r any
	return json.Unmarshal(left, &l) == nil && json.Unmarshal(right, &r) == nil && reflect.DeepEqual(l, r)
}

// ensureGroup adds want to hooks[event] unless an identical group is already there.
// Groups the user edited (other matchers, extra handlers) are left as they are.
func ensureGroup(doc object, event string, want any) (bool, error) {
	hooks, err := parseObject(doc["hooks"])
	if err != nil {
		return false, err
	}
	var groups []json.RawMessage
	if raw, ok := hooks[event]; ok {
		if err := json.Unmarshal(raw, &groups); err != nil || groups == nil {
			return false, fmt.Errorf("%s must be an array", event)
		}
	}
	encoded, err := json.Marshal(want)
	if err != nil {
		return false, err
	}
	for _, group := range groups {
		if sameJSON(group, encoded) {
			return false, nil
		}
	}
	if hooks[event], err = json.Marshal(append(groups, encoded)); err != nil {
		return false, err
	}
	doc["hooks"], err = json.Marshal(hooks)
	return err == nil, err
}

// plain は & や < を \u0026 などに変えずに書く (許可の規則をそのまま残す)。
func plain(value any) (json.RawMessage, error) {
	var b bytes.Buffer
	encoder := json.NewEncoder(&b)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(value)
	return b.Bytes(), err
}

// allowTools は permissions.allow に無いものだけ足す。
func allowTools(rules ...string) func(object) (bool, error) {
	return func(doc object) (bool, error) {
		permissions, err := parseObject(doc["permissions"])
		if err != nil {
			return false, err
		}
		var allow []string
		if raw, ok := permissions["allow"]; ok {
			if err := json.Unmarshal(raw, &allow); err != nil || allow == nil {
				return false, errors.New("permissions.allow must be an array of strings")
			}
		}
		before := len(allow)
		for _, rule := range rules {
			if !slices.Contains(allow, rule) {
				allow = append(allow, rule)
			}
		}
		if len(allow) == before {
			return false, nil
		}
		if permissions["allow"], err = plain(allow); err != nil {
			return false, err
		}
		doc["permissions"], err = plain(permissions)
		return err == nil, err
	}
}

// managedSettings はこのマシンの ~/.claude/settings.json に入れる設定をまとめる。
func managedSettings(executable, goos string, mekiki bool) []func(object) (bool, error) {
	self := shellQuote(executable)
	group := func(event, matcher, command string, timeout int) func(object) (bool, error) {
		return func(doc object) (bool, error) {
			return ensureGroup(doc, event, timedHook{matcher, []timedHandler{{"command", self + " " + command, timeout}}})
		}
	}
	changes := []func(object) (bool, error){
		// 開いている job-failure イシューを起動時に知らせる (dotfiles:job-failures スキル)。
		group("SessionStart", "", "job-failure-hook", 8),
	}
	// mekiki が入っているときだけ、パッケージを入れる前の検査を足す。
	if mekiki {
		changes = append(changes, configureMekiki)
	}
	if goos == "darwin" {
		// 返事を待つあいだ Mac を起こしておく (awake-monitor の ACK を待つ)。Stop は transcript に
		// stop_hook_summary を書かせるためだけに登録する。
		changes = append(changes, group("UserPromptSubmit", "", "awake-hook", 15), group("Stop", "", "awake-hook", 5), configureSandbox)
		// simlock を通さずにシミュレーターを動かすときだけ承認を求め、simlock には承認を求めない。
		changes = append(changes, group("PreToolUse", "Bash|Monitor|mcp__.*__DeviceInteractionStart.*", "simlock-guard", 10),
			allowTools("Bash(simlock *)", "mcp__simlock__*"))
	}
	return changes
}

func apply(home, executable, goos string, stderr io.Writer) (bool, error) {
	path := filepath.Join(home, mekikiRelative)
	meta, err := os.Stat(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		// latest が壊れたリンクのときや、版の中に実行ファイルが無いときは未導入と区別する。
		if _, linkErr := os.Lstat(filepath.Dir(path)); !errors.Is(linkErr, os.ErrNotExist) {
			return false, err
		}
		fmt.Fprintln(stderr, "dotops claude-settings: mekiki が無いので PreToolUse の追加を飛ばす")
	case err != nil:
		return false, err
	case !meta.Mode().IsRegular() || meta.Mode().Perm()&0111 == 0:
		return false, fmt.Errorf("%s は実行できる通常のファイルではない", path)
	}
	changes := managedSettings(executable, goos, meta != nil)
	changed, err := updateSettings(filepath.Join(home, ".claude"), "settings.json", func(doc object) (bool, error) {
		changed := false
		for _, change := range changes {
			c, err := change(doc)
			if err != nil {
				return false, err
			}
			changed = changed || c
		}
		return changed, nil
	})
	// Codex を使う Mac では ~/.codex/hooks.json にも足す。Codex は、足した hook をユーザーが信頼するまで動かさない。
	if codex := filepath.Join(home, ".codex"); err == nil && goos == "darwin" {
		if _, statErr := os.Stat(codex); statErr == nil {
			var added bool
			added, err = updateSettings(codex, "hooks.json", func(doc object) (bool, error) {
				return ensureGroup(doc, "PreToolUse", timedHook{"Bash|mcp__.*__DeviceInteractionStart.*",
					[]timedHandler{{"command", shellQuote(executable) + " simlock-guard --codex", 10}}})
			})
			changed = changed || added
		}
	}
	return changed, err
}

// ClaudeSettings applies every managed hook and setting in one locked read-modify-write.
func ClaudeSettings(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	if len(args) != 0 {
		fmt.Fprintln(stderr, "usage: dotops claude-settings")
		return 2
	}
	home, err := installHome()
	var executable string
	if err == nil {
		executable, err = os.Executable()
	}
	var changed bool
	if err == nil {
		changed, err = apply(home, executable, runtime.GOOS, stderr)
	}
	if err != nil {
		fmt.Fprintln(stderr, "dotops claude-settings: 設定を最後まで書けなかった:", err)
		return 1
	}
	status := "up to date"
	if changed {
		status = "updated"
	}
	fmt.Fprintln(stdout, "dotops claude-settings:", status)
	return 0
}
