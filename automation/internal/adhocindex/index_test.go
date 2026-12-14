package adhocindex

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestRenderOrderAndVerbatimGeneratedMarkup(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("SCORIAN_ADHOC_DIR", dir)
	sectionDir := filepath.Join(dir, "sections")
	if err := os.Mkdir(sectionDir, 0700); err != nil {
		t.Fatal(err)
	}
	const install = `<a href="itms-services://?action=download-manifest&amp;url=https%3A%2F%2Fexample.invalid%2Ffixture">A &amp; B</a>`
	for name, content := range map[string]string{
		"Scorian.html": "<section>First</section>\n",
		"A & B.html":   install,
		"Zoo.html":     "<section>Last</section>\n",
		".hidden.html": "not included",
		"ignored.txt":  "not included",
	} {
		put(t, filepath.Join(sectionDir, name), content)
	}
	var out, stderr bytes.Buffer
	if code := Run(nil, nil, &out, &stderr); code != 0 || out.Len() != 0 || stderr.Len() != 0 {
		t.Fatalf("code=%d stdout=%q stderr=%q", code, &out, &stderr)
	}
	got, err := os.ReadFile(filepath.Join(dir, index))
	if err != nil {
		t.Fatal(err)
	}
	want := header + "<section>First</section>\n" + install + "<section>Last</section>\n" + footer
	if string(got) != want {
		t.Fatalf("rendered unexpected index: %q", got)
	}
}

func TestInvalidPathsDoNotReplaceIndex(t *testing.T) {
	for _, kind := range []string{"missing directory", "no HTML sections", "section symlink", "section directory", "section FIFO", "output symlink", "sections symlink", "root symlink", "malformed section name"} {
		t.Run(kind, func(t *testing.T) {
			dir := t.TempDir()
			indexPath := filepath.Join(dir, index)
			sectionDir := filepath.Join(dir, "sections")
			put(t, indexPath, "previous index")
			if kind != "missing directory" {
				if err := os.Mkdir(sectionDir, 0700); err != nil {
					t.Fatal(err)
				}
			}
			link := func(target, path string) {
				t.Helper()
				if err := os.Symlink(target, path); err != nil {
					t.Fatal(err)
				}
			}
			switch kind {
			case "section symlink":
				link(indexPath, filepath.Join(sectionDir, "Scorian.html"))
			case "section directory":
				if err := os.Mkdir(filepath.Join(sectionDir, "Scorian.html"), 0700); err != nil {
					t.Fatal(err)
				}
			case "section FIFO":
				if err := syscall.Mkfifo(filepath.Join(sectionDir, "Scorian.html"), 0600); err != nil {
					t.Fatal(err)
				}
			case "output symlink":
				target := filepath.Join(dir, "protected.txt")
				if err := os.Rename(indexPath, target); err != nil {
					t.Fatal(err)
				}
				link(target, indexPath)
				put(t, filepath.Join(sectionDir, "Scorian.html"), "<section>Fixture</section>")
			case "sections symlink":
				target := filepath.Join(dir, "other-sections")
				if err := os.Rename(sectionDir, target); err != nil {
					t.Fatal(err)
				}
				link(target, sectionDir)
			case "root symlink":
				target := dir
				dir = filepath.Join(t.TempDir(), "link")
				link(target, dir)
			case "malformed section name":
				put(t, filepath.Join(sectionDir, "line\nbreak.html"), "<section>Fixture</section>")
			}
			t.Setenv("SCORIAN_ADHOC_DIR", dir)
			var out, stderr bytes.Buffer
			if code := Run(nil, nil, &out, &stderr); code != 1 || out.Len() != 0 || stderr.Len() == 0 || strings.Contains(stderr.String(), dir) {
				t.Fatalf("code=%d stdout=%q stderr=%q", code, &out, &stderr)
			}
			got, err := os.ReadFile(indexPath)
			if err != nil || string(got) != "previous index" {
				t.Fatalf("changed index: %q, %v", got, err)
			}
			if kind == "output symlink" {
				fi, err := os.Lstat(indexPath)
				if err != nil || fi.Mode()&os.ModeSymlink == 0 {
					t.Fatal("index symlink was replaced")
				}
			}
			if scratch, err := filepath.Glob(filepath.Join(filepath.Dir(indexPath), ".index-*.tmp")); err != nil || len(scratch) > 0 {
				t.Fatalf("temporary file leaked: %v, %v", scratch, err)
			}
		})
	}
}

func put(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}
