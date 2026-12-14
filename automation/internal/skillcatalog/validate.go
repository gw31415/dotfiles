package skillcatalog

import (
	"fmt"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	quoted       = regexp.MustCompile(`^"[^"\\]+"$`)
	plainStart   = regexp.MustCompile(`^[a-zA-Z一-龯ぁ-んァ-ヿ]`)
	fenceMarker  = regexp.MustCompile(`^ {0,3}([` + "\x60" + `]{3,}|~{3,})(.*)$`)
	markdownLink = regexp.MustCompile(`\]\(\s*(?:<([^>]+)>|([^()\s]+))`)
)

func (c checkout) validate(path string) error {
	data, err := c.readText(path)
	if err != nil {
		return err
	}
	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	end := 0
	if len(lines) > 0 && lines[0] == "---" {
		for i, line := range lines[1:] {
			if line == "---" {
				end = i + 1
				break
			}
		}
	}
	bad := fmt.Errorf("%s: invalid SKILL.md frontmatter", path)
	if end == 0 {
		return bad
	}
	header := lines[1:end]
	name := filepath.Base(filepath.Dir(path))
	if name == "rex" && len(header) == 4 && header[2] == "metadata:" && header[3] == `  rex-stub: "2"` {
		header = header[:2]
	}
	if len(header) != 2 {
		return bad
	}
	for i, key := range []string{"name", "description"} {
		value, ok := strings.CutPrefix(header[i], key+": ")
		if !ok {
			return bad
		}
		if strings.HasPrefix(value, `"`) {
			if !quoted.MatchString(value) {
				return bad
			}
			value = value[1 : len(value)-1]
		} else {
			if !plainStart.MatchString(value) || strings.Contains(value, ": ") || strings.Contains(value, " #") || strings.HasSuffix(value, ":") {
				return bad
			}
			switch strings.ToLower(strings.TrimSpace(value)) {
			case "yes", "no", "true", "false", "null", "on", "off":
				return bad
			}
		}
		if strings.TrimSpace(value) == "" || utf8.RuneCountInString(value) > 1024 {
			return bad
		}
		for _, ch := range value {
			if !unicode.IsPrint(ch) {
				return bad
			}
		}
		if i == 0 && (value != name || !localName.MatchString(value)) {
			return bad
		}
	}
	return c.references(path, lines[end+1:])
}

func (c checkout) references(path string, lines []string) error {
	parent := filepath.Dir(path)
	var fence string
	for _, line := range lines {
		marker := fenceMarker.FindStringSubmatch(line)
		if fence != "" {
			if len(marker) != 0 && marker[1][0] == fence[0] && len(marker[1]) >= len(fence) && strings.TrimSpace(marker[2]) == "" {
				fence = ""
			}
			continue
		}
		if len(marker) != 0 {
			fence = marker[1]
			continue
		}
		line = stripInlineCode(line)
		for _, m := range markdownLink.FindAllStringSubmatchIndex(line, -1) {
			if m[0] > 0 && line[m[0]-1] == '\\' {
				continue
			}
			start, end := m[2], m[3]
			if start < 0 {
				start, end = m[4], m[5]
			}
			raw := line[start:end]
			link, err := url.Parse(raw)
			if err != nil {
				return fmt.Errorf("%s: invalid packaged reference: %q", path, raw)
			}
			if link.Scheme != "" || link.Host != "" || link.Path == "" {
				continue
			}
			child := filepath.FromSlash(link.Path)
			isLocal := filepath.IsLocal(child)
			for _, component := range strings.Split(child, string(filepath.Separator)) {
				if component == ".." {
					isLocal = false
				}
			}
			if isLocal {
				info, err := c.noLink(filepath.Join(parent, child))
				if err == nil && info.Mode().IsRegular() {
					continue
				}
			}
			return fmt.Errorf("%s: invalid packaged reference: %q", path, raw)
		}
	}
	return nil
}

func stripInlineCode(s string) string {
	type run struct{ start, end, next int }
	var runs []run
	for i := 0; i < len(s); {
		if s[i] != 0x60 {
			i++
			continue
		}
		start := i
		for i < len(s) && s[i] == 0x60 {
			i++
		}
		runs = append(runs, run{start: start, end: i, next: -1})
	}
	nearest := make(map[int]int)
	for i := len(runs) - 1; i >= 0; i-- {
		size := runs[i].end - runs[i].start
		if next, ok := nearest[size]; ok {
			runs[i].next = next
		}
		nearest[size] = i
	}
	var clean strings.Builder
	start := 0
	for i := 0; i < len(runs); i++ {
		r := runs[i]
		if r.next < 0 {
			continue
		}
		end := runs[r.next].end
		clean.WriteString(s[start:r.start])
		clean.WriteString(strings.Repeat(" ", end-r.start))
		start = end
		i = r.next
	}
	clean.WriteString(s[start:])
	return clean.String()
}
