package hooksetup

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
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
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	if !filepath.IsAbs(home) {
		return "", errors.New("invalid home directory")
	}
	return home, nil
}

func wantsInstall(args []string) bool { return len(args) == 1 && args[0] == "--install" }

// Mekiki registers the existing external Bash guard; it never runs or reconfigures Mekiki.
func Mekiki(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	if !wantsInstall(args) {
		fmt.Fprintln(stderr, "usage: dotops claude-mekiki --install")
		return 2
	}
	home, err := installHome()
	if err == nil {
		meta, check := os.Stat(filepath.Join(home, mekikiRelative))
		switch {
		case errors.Is(check, os.ErrNotExist):
			fmt.Fprintln(stdout, "claude-mekiki: hook skipped (mekiki が入っていない。mise install のあとでもう一度)")
			return 0
		case check != nil:
			// Do not modify settings when the existing executable cannot be verified.
		case !meta.Mode().IsRegular() || meta.Mode().Perm()&0111 == 0:
			// A directory or non-executable is not a working package guard.
		default:
			changed, updateErr := updateSettings(home, configureMekiki)
			if updateErr == nil {
				status := "already installed"
				if changed {
					status = "installed"
				}
				fmt.Fprintln(stdout, "claude-mekiki: hook", status)
				return 0
			}
		}
	}
	fmt.Fprintln(stderr, "claude-mekiki: hook install failed; settings not replaced")
	return 1
}

// Sandbox is scoped to the same macOS setup as the previous installer.
func Sandbox(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	if !wantsInstall(args) {
		fmt.Fprintln(stderr, "usage: dotops claude-sandbox --install")
		return 2
	}
	if runtime.GOOS != "darwin" {
		fmt.Fprintln(stdout, "claude-sandbox: skipped (macOS only)")
		return 0
	}
	return installSandbox(stdout, stderr)
}

func installSandbox(stdout, stderr io.Writer) int {
	if home, err := installHome(); err == nil {
		if changed, err := updateSettings(home, configureSandbox); err == nil {
			status := "already set"
			if changed {
				status = "installed"
			}
			fmt.Fprintln(stdout, "claude-sandbox:", status)
			return 0
		}
	}
	fmt.Fprintln(stderr, "claude-sandbox: install failed; settings not replaced")
	return 1
}
