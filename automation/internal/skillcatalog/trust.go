package skillcatalog

import (
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf8"

	"github.com/gw31415/dotfiles/automation/internal/paths"
)

func (c checkout) git(args ...string) (string, error) {
	cmd := exec.Command("/usr/bin/git", append([]string{"--no-replace-objects", "--literal-pathspecs", "-c", "protocol.allow=never", "-C", c.path}, args...)...)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "GIT_NO_LAZY_FETCH=1"}
	for _, pair := range os.Environ() {
		if !strings.HasPrefix(pair, "GIT_") && !strings.HasPrefix(pair, "PATH=") {
			cmd.Env = append(cmd.Env, pair)
		}
	}
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("git %s: %w", args[0], err)
	}
	return strings.TrimSuffix(string(out), "\n"), nil
}

func (c checkout) sameHead() error {
	current, err := c.git("rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return err
	}
	if current != c.head {
		return errors.New("checkout revision changed during skill validation")
	}
	return nil
}

func (c checkout) noLink(path string) (fs.FileInfo, error) {
	if !filepath.IsLocal(path) || filepath.Clean(path) != path {
		return nil, fmt.Errorf("invalid local path: %q", path)
	}
	cur := ""
	parts := strings.Split(path, string(filepath.Separator))
	var info fs.FileInfo
	for i, part := range parts {
		cur = filepath.Join(cur, part)
		stat, err := c.files.Lstat(cur)
		if err != nil {
			return nil, err
		}
		if stat.Mode()&os.ModeSymlink != 0 || (i < len(parts)-1 && !stat.IsDir()) {
			return nil, fmt.Errorf("linked or invalid source: %s", cur)
		}
		info = stat
	}
	return info, nil
}

func (c checkout) openRegular(path string) (*os.File, fs.FileInfo, error) {
	info, err := c.noLink(path)
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("not a regular file: %s", path)
	}
	f, err := c.files.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, nil, err
	}
	got, err := f.Stat()
	if err != nil || !got.Mode().IsRegular() || !os.SameFile(info, got) {
		f.Close()
		return nil, nil, fmt.Errorf("source changed during validation: %s", path)
	}
	return f, got, nil
}

func (c checkout) readText(path string) ([]byte, error) {
	f, _, err := c.openRegular(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	const maxText = 2 * 1024 * 1024
	data, err := io.ReadAll(io.LimitReader(f, maxText+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxText || !utf8.Valid(data) {
		return nil, fmt.Errorf("invalid or oversized text: %s", path)
	}
	return data, nil
}

func (c checkout) reviewed(path string) error {
	info, err := c.noLink(path)
	if err != nil {
		return err
	}
	raw, err := c.git("ls-tree", "--full-tree", "-rz", c.head, "--", path)
	if err != nil {
		return err
	}
	if raw == "" {
		return fmt.Errorf("untracked: %s", path)
	}
	expected := map[string]bool{path: true}
	for line := range strings.SplitSeq(strings.TrimSuffix(raw, "\x00"), "\x00") {
		attr, name, found := strings.Cut(line, "\t")
		items := strings.Fields(attr)
		if !found || len(items) != 3 || filepath.Clean(name) != name || (name != path && !strings.HasPrefix(name, path+"/")) ||
			items[1] != "blob" || (items[0] != "100644" && items[0] != "100755") || !objectID.MatchString(items[2]) {
			return fmt.Errorf("unreviewable Git entry in %s", path)
		}
		if err := c.compareBlob(name, items[2]); err != nil {
			return err
		}
		expected[name] = true
		for parent := filepath.Dir(name); strings.HasPrefix(parent, path+"/"); parent = filepath.Dir(parent) {
			expected[parent] = true
		}
	}
	if !info.IsDir() {
		return nil
	}
	return fs.WalkDir(c.files.FS(), path, func(name string, _ fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !expected[name] {
			return fmt.Errorf("unmanaged: %s", name)
		}
		return nil
	})
}

func (c checkout) compareBlob(name, oid string) error {
	f, info, err := c.openRegular(name)
	if err != nil {
		return err
	}
	defer f.Close()
	var h hash.Hash = sha1.New()
	if len(oid) == 64 {
		h = sha256.New()
	}
	fmt.Fprintf(h, "blob %d\x00", info.Size())
	n, err := io.Copy(h, f)
	if err != nil {
		return err
	}
	if n != info.Size() || hex.EncodeToString(h.Sum(nil)) != oid {
		return fmt.Errorf("changed: %s", name)
	}
	return nil
}

func projectionDir(parent *os.Root, name string, create bool) (*os.Root, error) {
	info, err := parent.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		if !create {
			return nil, nil
		}
		if err := parent.Mkdir(name, 0755); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
		info, err = parent.Lstat(name)
	}
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("conflict: %s", filepath.Join(parent.Name(), name))
	}
	child, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	opened, err := child.Lstat(".")
	if err != nil || !os.SameFile(info, opened) {
		child.Close()
		return nil, fmt.Errorf("changed projection directory: %s", filepath.Join(parent.Name(), name))
	}
	return child, nil
}

func (c checkout) codex(s skill, apply bool, stdout io.Writer) error {
	home, err := paths.Home()
	if err != nil {
		return err
	}
	home, err = filepath.EvalSymlinks(home)
	if err != nil {
		return err
	}
	handle, err := os.OpenRoot(home)
	if err != nil {
		return err
	}
	defer handle.Close()

	permanent := c.path == filepath.Join(home, ".config", "mise")
	agents, err := projectionDir(handle, ".agents", apply && permanent)
	if err != nil {
		return err
	}
	var skills *os.Root
	if agents != nil {
		defer agents.Close()
		skills, err = projectionDir(agents, "skills", apply && permanent)
		if err != nil {
			return err
		}
	}
	link := filepath.Join(home, ".agents", "skills", s.name)
	target := filepath.Join(c.path, s.path)
	if skills != nil {
		defer skills.Close()
		info, err := skills.Lstat(s.name)
		if err == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				val, err := skills.Readlink(s.name)
				if err == nil && val == target {
					_, err = fmt.Fprintln(stdout, "ok", link, "->", target)
					return err
				}
			}
			return fmt.Errorf("conflict: %s", link)
		}
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if apply {
		if !permanent {
			return errors.New("use the permanent checkout")
		}
		if err := skills.Symlink(target, s.name); err != nil {
			return err
		}
	}
	_, err = fmt.Fprintln(stdout, "link", link, "->", target)
	return err
}
