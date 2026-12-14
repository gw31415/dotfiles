package hooksetup

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

const (
	settingsLimit = 4 << 20
	// The job-failure installer uses this lock too.
	settingsLock = ".dotfiles-settings.lock"
)

type object map[string]json.RawMessage

// Refuse ambiguous duplicate security-relevant settings instead of normalizing them.
func parseObject(raw json.RawMessage) (object, error) {
	result := make(object)
	if raw == nil {
		return result, nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if first, err := dec.Token(); err != nil || first != json.Delim('{') {
		return nil, errors.New("expected object")
	}
	for dec.More() {
		token, err := dec.Token()
		if err != nil {
			return nil, err
		}
		key, ok := token.(string)
		if !ok {
			return nil, errors.New("invalid key")
		}
		if _, found := result[key]; found {
			return nil, errors.New("duplicate key")
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return nil, err
		}
		result[key] = value
	}
	if last, err := dec.Token(); err != nil || last != json.Delim('}') {
		return nil, errors.New("invalid object")
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errors.New("trailing JSON data")
	}
	return result, nil
}

func owned(meta os.FileInfo) bool {
	stat, ok := meta.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Geteuid()
}

func acquireSettingsLock(dir string) (*os.File, error) {
	f, err := os.OpenFile(filepath.Join(dir, settingsLock), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
	if err != nil {
		return nil, err
	}
	meta, err := f.Stat()
	if err == nil && (!owned(meta) || meta.Mode() != 0600) {
		err = errors.New("unexpected lock file")
	}
	if err == nil {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func readSettings(path string) ([]byte, os.FileInfo, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	meta, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !owned(meta) || !meta.Mode().IsRegular() || meta.Size() > settingsLimit {
		return nil, nil, errors.New("unexpected settings file")
	}
	data, err := io.ReadAll(io.LimitReader(f, settingsLimit+1))
	if err != nil {
		return nil, nil, err
	}
	if len(data) > settingsLimit {
		return nil, nil, errors.New("settings too large")
	}
	return data, meta, nil
}

func stageSettings(dir string, doc object) (path string, err error) {
	f, err := os.CreateTemp(dir, ".dotfiles-settings-")
	if err != nil {
		return "", err
	}
	name := f.Name()
	defer func() {
		f.Close()
		if err != nil {
			os.Remove(name)
		}
	}()
	if err := f.Chmod(0600); err != nil {
		return "", err
	}
	enc := json.NewEncoder(f)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	if err := enc.Encode(doc); err != nil {
		return "", err
	}
	if err := f.Sync(); err != nil {
		return "", err
	}
	return name, f.Close()
}

func updateSettings(home string, change func(object) (bool, error)) (bool, error) {
	dir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return false, err
	}
	dirMeta, err := os.Lstat(dir)
	if err != nil {
		return false, err
	}
	if !dirMeta.IsDir() || !owned(dirMeta) || dirMeta.Mode().Perm()&0022 != 0 {
		return false, errors.New("settings directory is not owned or is writable by others")
	}
	lock, err := acquireSettingsLock(dir)
	if err != nil {
		return false, err
	}
	defer lock.Close()
	path := filepath.Join(dir, "settings.json")
	before, initial, err := readSettings(path)
	missing := errors.Is(err, os.ErrNotExist)
	if err != nil && !missing {
		return false, err
	}
	doc, err := parseObject(before)
	if err != nil {
		return false, err
	}
	changed, err := change(doc)
	if err != nil || !changed {
		return false, err
	}

	staged, err := stageSettings(dir, doc)
	if err != nil {
		return false, err
	}
	defer os.Remove(staged)
	// A cooperating installer holds the same lock. Check for changes by other writers as well.
	latest, current, err := readSettings(path)
	if (missing && !errors.Is(err, os.ErrNotExist)) ||
		(!missing && (err != nil || !os.SameFile(initial, current) || !bytes.Equal(before, latest))) {
		return false, errors.New("settings changed during install")
	}
	if err := os.Rename(staged, path); err != nil {
		return false, err
	}
	return true, nil
}
