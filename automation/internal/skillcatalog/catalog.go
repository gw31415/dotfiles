// Package skillcatalog validates and projects local skills without loading their content.
package skillcatalog

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const marketplace = ".claude-plugin/marketplace.json"

var (
	pluginPath = regexp.MustCompile(`^\./(?:claude|macos|oci|pi)/plugins/[a-z0-9-]+$`)
	localName  = regexp.MustCompile(`^[a-z0-9-]+$`)
	repoName   = regexp.MustCompile(`^[a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+$`)
	objectID   = regexp.MustCompile(`^(?:[a-f0-9]{40}|[a-f0-9]{64})$`)
)

type options struct {
	root, revision, command, name string
	fixed, apply, help            bool
}

type plugin struct{ name, path string }
type skill struct{ name, plugin, path string }
type checkout struct {
	path, head string
	files      *os.Root
}

func parse(args []string) (options, error) {
	o := options{command: "check"}
	for len(args) > 0 {
		a := args[0]
		args = args[1:]
		switch a {
		case "-h", "--help":
			o.help = true
			return o, nil
		case "--revision", "--root":
			if len(args) == 0 {
				return o, fmt.Errorf("%s requires a value", a)
			}
			if a == "--revision" {
				if o.fixed {
					return o, errors.New("duplicate --revision")
				}
				o.fixed, o.revision = true, args[0]
			} else {
				if o.root != "" || !filepath.IsAbs(args[0]) {
					return o, errors.New("--root requires one absolute path")
				}
				o.root = args[0]
			}
			args = args[1:]
		case "check":
			if len(args) != 0 {
				return o, errors.New("check accepts no arguments")
			}
			return o, nil
		case "claude", "codex":
			o.command = a
			if a == "codex" && len(args) > 0 && args[0] == "--apply" {
				o.apply = true
				args = args[1:]
			}
			if a == "codex" && len(args) == 2 && args[1] == "--apply" && !o.apply {
				o.apply = true
				args = args[:1]
			}
			if len(args) != 1 || !localName.MatchString(args[0]) {
				return o, errors.New("expected one local plugin or skill name")
			}
			o.name = args[0]
			return o, nil
		default:
			return o, fmt.Errorf("unknown argument %q", a)
		}
	}
	return o, nil
}

// Run consumes only CLI arguments; stdin is intentionally never interpreted.
func Run(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	o, err := parse(args)
	if err != nil || o.help {
		dest := stdout
		if err != nil {
			dest = stderr
			fmt.Fprintln(dest, err)
		}
		fmt.Fprintln(dest, "usage: skills [--root path] [--revision SHA] [check | claude plugin | codex skill [--apply]]")
		if err != nil {
			return 2
		}
		return 0
	}
	if err := run(o, stdout, stderr); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

func run(o options, stdout, stderr io.Writer) error {
	input := o.root
	if input == "" {
		input = "."
	}
	root, err := filepath.Abs(input)
	if err != nil {
		return err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return err
	}
	handle, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer handle.Close()
	c := checkout{path: root, files: handle}
	gitRoot, err := c.git("rev-parse", "--show-toplevel")
	if err != nil {
		return err
	}
	if gitRoot != root {
		return errors.New("skills catalogue checkout must be the Git worktree root")
	}
	c.head, err = c.git("rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return err
	}
	if !objectID.MatchString(c.head) {
		return errors.New("invalid checkout revision")
	}
	fmt.Fprintln(stderr, "checkout", root, "HEAD", c.head)
	if o.fixed && c.head != o.revision {
		return errors.New("revision mismatch")
	}
	if o.fixed || o.command != "check" {
		if err := c.reviewed(marketplace); err != nil {
			return err
		}
	}
	plugins, skills, err := c.catalogue()
	if err != nil {
		return err
	}
	if o.fixed {
		for _, p := range plugins {
			if p.path != "" {
				if err := c.reviewed(p.path); err != nil {
					return err
				}
			}
		}
	}
	switch o.command {
	case "claude":
		for _, p := range plugins {
			if p.name != o.name || p.path == "" {
				continue
			}
			if err := c.reviewed(p.path); err != nil {
				return err
			}
			if err := c.sameHead(); err != nil {
				return err
			}
			_, err := fmt.Fprintln(stdout, "claude --plugin-dir", shellQuote(filepath.Join(root, p.path)))
			return err
		}
		return errors.New("unknown local plugin")
	case "codex":
		for _, s := range skills {
			if s.name != o.name {
				continue
			}
			if err := c.reviewed(s.path); err != nil {
				return err
			}
			if err := c.sameHead(); err != nil {
				return err
			}
			return c.codex(s, o.apply, stdout)
		}
		return errors.New("unknown local skill")
	}
	if o.fixed {
		if err := c.sameHead(); err != nil {
			return err
		}
	}
	fmt.Fprintln(stdout, "offline: remote versions and client refresh unknown")
	for _, p := range plugins {
		if p.path == "" {
			fmt.Fprintln(stdout, "external", p.name)
		}
	}
	for _, s := range skills {
		fmt.Fprintf(stdout, "%s:%s %s\n", s.plugin, s.name, s.path)
	}
	_, err = fmt.Fprintf(stdout, "skills:check: %d local skills\n", len(skills))
	return err
}

func shellQuote(s string) string {
	if regexp.MustCompile(`^[a-zA-Z0-9_@%+=:,./-]+$`).MatchString(s) {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'"'"'`) + "'"
}

func (c checkout) catalogue() ([]plugin, []skill, error) {
	var market struct {
		Plugins []struct {
			Name   string
			Source json.RawMessage
		}
	}
	if err := c.manifest(marketplace, &market); err != nil {
		return nil, nil, err
	}
	if len(market.Plugins) == 0 {
		return nil, nil, errors.New("empty marketplace")
	}
	var plugins []plugin
	var skills []skill
	names := make(map[string]bool)
	pluginFiles := make(map[string]bool)
	skillFiles := make(map[string]bool)
	skillNames := make(map[string]bool)
	for _, entry := range market.Plugins {
		if !localName.MatchString(entry.Name) || names[entry.Name] {
			return nil, nil, fmt.Errorf("invalid or duplicate plugin: %q", entry.Name)
		}
		names[entry.Name] = true
		p := plugin{name: entry.Name}
		var local string
		if err := json.Unmarshal(entry.Source, &local); err != nil {
			var ext struct{ Source, Repo, URL, Path string }
			if err := json.Unmarshal(entry.Source, &ext); err != nil {
				return nil, nil, fmt.Errorf("invalid external plugin: %s", entry.Name)
			}
			repo := ext.Repo
			if ext.Source == "git-subdir" {
				repo = strings.TrimSuffix(strings.TrimPrefix(ext.URL, "https://github.com/"), ".git")
			}
			known := ext.Source == "github" || ext.Source == "git-subdir" && strings.HasPrefix(ext.URL, "https://github.com/") && ext.Path != "." && filepath.IsLocal(ext.Path)
			if !known || !repoName.MatchString(repo) || strings.HasSuffix(repo, "/.") || strings.HasSuffix(repo, "/..") {
				return nil, nil, fmt.Errorf("invalid external plugin: %s", entry.Name)
			}
			plugins = append(plugins, p)
			continue
		}
		if !pluginPath.MatchString(local) {
			return nil, nil, fmt.Errorf("invalid local plugin path: %q", local)
		}
		p.path = local[2:]
		m := p.path + "/.claude-plugin/plugin.json"
		var data struct{ Name string }
		if err := c.manifest(m, &data); err != nil {
			return nil, nil, err
		}
		if data.Name != p.name || pluginFiles[m] {
			return nil, nil, fmt.Errorf("plugin name or path mismatch: %s", m)
		}
		pluginFiles[m] = true
		plugins = append(plugins, p)
		paths, err := fs.Glob(c.files.FS(), p.path+"/skills/*/SKILL.md")
		if err != nil || len(paths) == 0 {
			return nil, nil, fmt.Errorf("empty plugin: %s", p.name)
		}
		for _, file := range paths {
			parent := filepath.Dir(file)
			name := filepath.Base(parent)
			if skillNames[name] {
				return nil, nil, fmt.Errorf("duplicate skill: %s", name)
			}
			if err := c.validate(file); err != nil {
				return nil, nil, err
			}
			skillNames[name] = true
			skillFiles[file] = true
			skills = append(skills, skill{name, p.name, parent})
		}
	}
	for _, check := range []struct {
		glob, label string
		names       map[string]bool
	}{
		{"*/plugins/*/.claude-plugin/plugin.json", "plugin", pluginFiles},
		{"*/plugins/*/skills/*/SKILL.md", "skill", skillFiles},
	} {
		actual, err := fs.Glob(c.files.FS(), check.glob)
		if err != nil {
			return nil, nil, err
		}
		for _, path := range actual {
			if !check.names[path] {
				return nil, nil, fmt.Errorf("unlisted %s: %s", check.label, path)
			}
		}
	}
	return plugins, skills, nil
}

func (c checkout) manifest(path string, out any) error {
	data, err := c.readText(path)
	if err != nil {
		return err
	}
	if err := uniqueJSON(data); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	if err := json.Unmarshal(data, out); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

// encoding/json otherwise silently accepts duplicate keys (including differently-cased members).
func uniqueJSON(data []byte) error {
	d := json.NewDecoder(strings.NewReader(string(data)))
	d.UseNumber()
	var value func(int) error
	value = func(depth int) error {
		if depth > 64 {
			return errors.New("manifest nesting limit")
		}
		token, err := d.Token()
		if err != nil {
			return err
		}
		switch token {
		case json.Delim('{'):
			seen := make(map[string]bool)
			for d.More() {
				key, err := d.Token()
				if err != nil {
					return err
				}
				k, ok := key.(string)
				if !ok || seen[strings.ToLower(k)] {
					return fmt.Errorf("duplicate or invalid manifest key: %v", key)
				}
				folded := strings.ToLower(k)
				switch folded {
				case "plugins", "name", "source", "repo":
					if k != folded {
						return fmt.Errorf("invalid manifest key: %q", k)
					}
				}
				seen[folded] = true
				if err := value(depth + 1); err != nil {
					return err
				}
			}
			_, err = d.Token()
		case json.Delim('['):
			for d.More() {
				if err := value(depth + 1); err != nil {
					return err
				}
			}
			_, err = d.Token()
		}
		return err
	}
	if err := value(0); err != nil {
		return err
	}
	if _, err := d.Token(); err != io.EOF {
		return errors.New("trailing manifest input")
	}
	return nil
}
