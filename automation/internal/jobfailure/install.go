package jobfailure

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
)

const (
	// Match the original installer's exact shell form. Claude expands $HOME at runtime.
	legacyHookCommand = "python3 $HOME/.config/mise/files/claude-job-failures.py"
	maxSettingsBytes  = 4 << 20
)

type commandHook struct {
	Type    string `json:"type"`
	Command string `json:"command"`
	Timeout int    `json:"timeout"`
}
type hookGroup struct {
	Hooks []commandHook `json:"hooks"`
}

func managedGroup(command string) hookGroup {
	return hookGroup{[]commandHook{{"command", command, 8}}}
}

func equalGroup(left, right []byte) bool {
	var l, r any
	return json.Unmarshal(left, &l) == nil && json.Unmarshal(right, &r) == nil && reflect.DeepEqual(l, r)
}

func settingsObject(raw json.RawMessage) (map[string]json.RawMessage, error) {
	object := make(map[string]json.RawMessage)
	if raw != nil {
		if err := json.Unmarshal(raw, &object); err != nil {
			return nil, err
		}
		if object == nil {
			return nil, errors.New("settings must be a JSON object")
		}
	}
	return object, nil
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\"'\"'") + "'" }

func installHook(home, executable string) (bool, error) {
	return updateHook(home, executable, false)
}

func rollbackHook(home, executable string) (bool, error) {
	return updateHook(home, executable, true)
}

func updateHook(home, executable string, rollback bool) (bool, error) {
	directory := filepath.Join(home, ".claude")
	settings := filepath.Join(directory, "settings.json")
	if rollback {
		if _, err := os.Lstat(settings); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return false, nil
			}
			return false, err
		}
	} else if err := os.MkdirAll(directory, 0700); err != nil {
		return false, err
	}
	lock, err := lockFile(filepath.Join(directory, ".dotfiles-settings.lock"))
	if err != nil {
		return false, err
	}
	defer lock.Close()
	before, meta, err := readRegular(settings, maxSettingsBytes)
	missing := errors.Is(err, os.ErrNotExist)
	if err != nil && !missing {
		return false, err
	}
	cfg, err := settingsObject(before)
	if err != nil {
		return false, err
	}
	hooks, err := settingsObject(cfg["hooks"])
	if err != nil {
		return false, err
	}
	var groups []json.RawMessage
	if raw := hooks["SessionStart"]; raw != nil {
		if err := json.Unmarshal(raw, &groups); err != nil {
			return false, err
		}
		if groups == nil {
			return false, errors.New("SessionStart must be an array")
		}
	}
	legacy, err := json.Marshal(managedGroup(legacyHookCommand))
	if err != nil {
		return false, err
	}
	want, err := json.Marshal(managedGroup(shellQuote(executable) + " job-failure-hook"))
	if err != nil {
		return false, err
	}
	var kept []json.RawMessage
	if rollback {
		kept = revertManagedGroups(groups, want, legacy)
		if kept == nil {
			return false, nil
		}
	} else {
		kept = installManagedGroups(groups, want, legacy)
		if kept == nil && !missing && ownMode(meta, 0600) {
			return false, nil
		}
		if kept == nil {
			kept = groups
		}
	}
	hooks["SessionStart"], err = json.Marshal(kept)
	if err != nil {
		return false, err
	}
	cfg["hooks"], err = json.Marshal(hooks)
	if err != nil {
		return false, err
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	if err := enc.Encode(cfg); err != nil {
		return false, err
	}
	// Don't knowingly overwrite an independent settings edit during preparation.
	latest, latestMeta, err := readRegular(settings, maxSettingsBytes)
	if (missing && !errors.Is(err, os.ErrNotExist)) ||
		(!missing && (err != nil || !os.SameFile(meta, latestMeta) || !bytes.Equal(before, latest))) {
		return false, errors.New("settings changed during update")
	}
	return true, atomicWrite(settings, out.Bytes())
}

func installManagedGroups(groups []json.RawMessage, want, legacy []byte) []json.RawMessage {
	kept := make([]json.RawMessage, 0, len(groups)+1)
	found, changed := false, false
	for _, group := range groups {
		matchesWant := equalGroup(group, want)
		if !matchesWant && !equalGroup(group, legacy) {
			kept = append(kept, group)
			continue
		}
		if found || !matchesWant {
			changed = true
		}
		if !found {
			kept = append(kept, want)
			found = true
		}
	}
	if !found {
		kept = append(kept, want)
		changed = true
	}
	if !changed {
		return nil
	}
	return kept
}

func revertManagedGroups(groups []json.RawMessage, modern, legacy []byte) []json.RawMessage {
	legacyPresent := false
	for _, group := range groups {
		if equalGroup(group, legacy) {
			legacyPresent = true
			break
		}
	}
	kept := make([]json.RawMessage, 0, len(groups))
	changed := false
	for _, group := range groups {
		if !equalGroup(group, modern) {
			kept = append(kept, group)
			continue
		}
		changed = true
		if !legacyPresent {
			kept = append(kept, legacy)
			legacyPresent = true
		}
	}
	if !changed {
		return nil
	}
	return kept
}
