package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

func (r *relay) resultPath(server, label, marker string) string {
	if r.localRex == "" || server != r.localRex {
		return reapLog(label)
	}
	state := os.Getenv("XDG_STATE_HOME")
	if !filepath.IsAbs(state) {
		state = homeDir(".local", "state")
	}
	// 同名のタブが同時に終わっても、別の呼び出しの結果を上書きしない。
	name := strings.TrimSuffix(filepath.Base(reapLog(label)), ".log")
	return filepath.Join(state, "tailnet-relay", "results", name[:min(len(name), 160)]+"-"+strings.TrimPrefix(marker, "__relay_exit_")+".log")
}

func saveLocalResult(path, text string) error {
	dir := filepath.Dir(path)
	// XDG の基点から下は、途中の tailnet-relay もリンク越しに作らない。
	base := filepath.Dir(filepath.Dir(dir))
	if err := os.MkdirAll(base, 0700); err != nil {
		return err
	}
	state, err := os.OpenRoot(base)
	if err != nil {
		return err
	}
	defer state.Close()
	app, err := privateChild(state, filepath.Base(filepath.Dir(dir)))
	if err != nil {
		return err
	}
	defer app.Close()
	root, err := privateChild(app, filepath.Base(dir))
	if err != nil {
		return err
	}
	defer root.Close()
	tmp := ".result-" + randHex(16)
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	_, err = f.WriteString(text + "\n")
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return root.Rename(tmp, filepath.Base(path))
}

func privateChild(parent *os.Root, name string) (*os.Root, error) {
	if err := parent.Mkdir(name, 0700); err != nil && !os.IsExist(err) {
		return nil, err
	}
	info, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(st.Uid) != os.Geteuid() || info.Mode() != os.ModeDir|0700 {
		return nil, errors.New("結果の保存先は所有者専用の実ディレクトリが必要")
	}
	child, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	opened, err := child.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		child.Close()
		return nil, errors.New("結果の保存先が変わった")
	}
	return child, nil
}
