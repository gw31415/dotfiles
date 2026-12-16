// Package paths resolves the home-based paths used by dotops.
package paths

import (
	"errors"
	"os"
	"path/filepath"
)

// Home checks that the configured home is absolute. It returns the original
// value alongside an error so legacy best-effort defaults can stay unchanged.
func Home() (string, error) {
	home, err := os.UserHomeDir()
	if err == nil && !filepath.IsAbs(home) {
		err = errors.New("invalid home directory")
	}
	return home, err
}

// StateDir joins name to ~/.local/state, without consulting XDG_STATE_HOME.
func StateDir(name string) (string, error) {
	return underHome(".local/state", name)
}

// ConfigDir joins name to ~/.config, without consulting XDG_CONFIG_HOME.
func ConfigDir(name string) (string, error) {
	return underHome(".config", name)
}

func underHome(dir, name string) (string, error) {
	home, err := Home()
	return filepath.Join(home, dir, name), err
}
