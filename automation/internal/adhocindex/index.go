// Package adhocindex assembles the local Ad Hoc index without making a network request.
package adhocindex

import (
	"crypto/rand"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"

	"github.com/gw31415/dotfiles/automation/internal/paths"
)

//go:embed header.html
var header string

//go:embed footer.html
var footer string

const index = "index.html"

func Run(_ []string, _ io.Reader, _, stderr io.Writer) int {
	dir := os.Getenv("SCORIAN_ADHOC_DIR")
	if dir == "" {
		home, err := paths.Home()
		if err != nil {
			fmt.Fprintln(stderr, "render-index: HOME is not set")
			return 1
		}
		dir = filepath.Join(home, ".local/share/scorian-adhoc")
	}
	if err := render(dir); err != nil {
		fmt.Fprintln(stderr, "render-index:", err)
		return 1
	}
	return 0
}

func render(dir string) error {
	dir = filepath.Clean(dir)
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return errors.New("output root is missing or is not a real directory")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return errors.New("cannot open output root")
	}
	defer root.Close()
	current, err := root.Stat(".")
	if err != nil || !os.SameFile(info, current) {
		return errors.New("output root changed")
	}
	previous, err := indexInfo(root)
	if err != nil {
		return err
	}
	info, err = root.Lstat("sections")
	if err != nil || !info.IsDir() {
		return errors.New("sections is missing or is not a real directory")
	}
	sections, err := root.OpenRoot("sections")
	if err != nil {
		return errors.New("cannot open sections directory")
	}
	defer sections.Close()
	current, err = sections.Stat(".")
	if err != nil || !os.SameFile(info, current) {
		return errors.New("sections directory changed")
	}
	sectionDir := current
	names, err := sectionNames(sections)
	if err != nil {
		return err
	}

	tmp := ".index-" + rand.Text() + ".tmp"
	f, err := root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return errors.New("cannot create temporary index")
	}
	defer root.Remove(tmp)
	defer f.Close()
	if err := writeIndex(f, sections, names); err != nil {
		return err
	}
	if previous != nil && f.Chmod(previous.Mode().Perm()) != nil {
		return errors.New("cannot preserve index permissions")
	}
	if f.Sync() != nil || f.Close() != nil {
		return errors.New("cannot finish temporary index")
	}
	now, err := indexInfo(root)
	if err != nil {
		return err
	}
	if (previous == nil) != (now == nil) || (previous != nil && !sameRevision(previous, now)) {
		return errors.New("index changed during render")
	}
	nowDir, err := root.Lstat("sections")
	if err != nil || !sameRevision(sectionDir, nowDir) {
		return errors.New("sections directory changed during render")
	}
	if err := root.Rename(tmp, index); err != nil {
		return errors.New("cannot replace index")
	}
	return nil
}

func indexInfo(root *os.Root) (fs.FileInfo, error) {
	fi, err := root.Lstat(index)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil || !fi.Mode().IsRegular() {
		return nil, errors.New("index is not a regular file")
	}
	return fi, nil
}

func sameRevision(a, b fs.FileInfo) bool {
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime()) && a.Mode() == b.Mode()
}

func sectionNames(dir *os.Root) ([]string, error) {
	d, err := dir.Open(".")
	if err != nil {
		return nil, errors.New("cannot open sections listing")
	}
	defer d.Close()
	entries, err := d.ReadDir(-1)
	if err != nil {
		return nil, errors.New("cannot read sections listing")
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".html") {
			continue
		}
		if !utf8.ValidString(name) || strings.IndexFunc(name, unicode.IsControl) >= 0 {
			return nil, errors.New("invalid section filename")
		}
		if !entry.Type().IsRegular() {
			return nil, errors.New("section is not a regular file")
		}
		names = append(names, name)
	}
	if len(names) == 0 {
		return nil, errors.New("no HTML sections")
	}
	slices.Sort(names)
	if i, ok := slices.BinarySearch(names, "Scorian.html"); ok && i > 0 {
		copy(names[1:i+1], names[:i])
		names[0] = "Scorian.html"
	}
	return names, nil
}

func writeIndex(out io.Writer, dir *os.Root, names []string) error {
	if _, err := io.WriteString(out, header); err != nil {
		return errors.New("cannot write index header")
	}
	for _, name := range names {
		if err := copySection(out, dir, name); err != nil {
			return err
		}
	}
	if _, err := io.WriteString(out, footer); err != nil {
		return errors.New("cannot write index footer")
	}
	return nil
}

func copySection(out io.Writer, dir *os.Root, name string) error {
	// The publisher writes finished markup, including itms-services links.
	// Re-escaping it here would change the links and the established byte format.
	before, err := dir.Lstat(name)
	if err != nil || !before.Mode().IsRegular() {
		return errors.New("section is not a regular file")
	}
	// Root confines link resolution; compare the opened inode to the
	// Lstat result before reading so a swapped link is not trusted.
	f, err := dir.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return errors.New("cannot open section")
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !sameRevision(before, opened) {
		return errors.New("section changed before read")
	}
	n, err := io.Copy(out, io.LimitReader(f, before.Size()))
	if err != nil {
		return errors.New("cannot copy section")
	}
	after, err := dir.Lstat(name)
	if err != nil || !sameRevision(before, after) || n != before.Size() {
		return errors.New("section changed during read")
	}
	return nil
}
