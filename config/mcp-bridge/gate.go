package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
)

// gateServer exposes every executable in dir as one tool, and nothing else:
// the same allow-list the Pi's SSH entrance (agent-gate) uses. Commands are
// started directly, never through a shell.
func gateServer(dir string) *server {
	return &server{
		instructions: "Runs the allowed commands on this machine (home appliances, printer, waking the Mac). Pass each command's arguments as a list; put --help in args to see a command's usage.",
		tools:        func() []tool { return gateTools(dir) },
	}
}

func gateTools(dir string) []tool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var tools []tool
	for _, e := range entries {
		name := e.Name()
		path := filepath.Join(dir, name)
		info, err := os.Stat(path)
		if err != nil || strings.HasPrefix(name, ".") || !info.Mode().IsRegular() || info.Mode()&0o111 == 0 {
			continue
		}
		tools = append(tools, tool{
			name:        name,
			description: gateDescription(path, name),
			schema: schema(nil, map[string]any{
				"args":         map[string]any{"type": "array", "items": str, "description": "Command-line arguments, one per item."},
				"stdin_base64": map[string]any{"type": "string", "description": "Bytes for the command's standard input (for example the document to print), base64-encoded."},
			}),
			run: func(a args) ([]content, error) { return gateRun(path, a) },
		})
	}
	sort.Slice(tools, func(i, j int) bool { return tools[i].name < tools[j].name })
	return tools
}

// gateDescription reads the "# agent: ..." line that documents a command.
func gateDescription(path, name string) string {
	f, err := os.Open(path)
	if err != nil {
		return name
	}
	defer f.Close()
	head := make([]byte, 4096)
	n, _ := f.Read(head)
	for _, line := range strings.Split(string(head[:n]), "\n") {
		if d, ok := strings.CutPrefix(line, "# agent: "); ok {
			return strings.TrimSpace(d)
		}
	}
	return name
}

func gateRun(path string, a args) ([]content, error) {
	var argv []string
	if list, ok := a["args"].([]any); ok {
		for _, v := range list {
			s, ok := v.(string)
			if !ok {
				return nil, errors.New("args must be a list of strings")
			}
			argv = append(argv, s)
		}
	} else if a["args"] != nil {
		return nil, errors.New("args must be a list of strings")
	}
	ctx, cancel := context.WithTimeout(context.Background(), callTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, argv...)
	if b64 := a.str("stdin_base64"); b64 != "" {
		data, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			return nil, fmt.Errorf("stdin_base64: %w", err)
		}
		cmd.Stdin = bytes.NewReader(data)
	}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()
	status := 0
	var ee *exec.ExitError
	switch {
	case ctx.Err() == context.DeadlineExceeded:
		return nil, errors.New(clip(strings.ToValidUTF8(out.String(), "�")) + "\n[stopped: the command did not finish in time]")
	case errors.As(err, &ee):
		status = ee.ExitCode()
	case err != nil:
		return nil, err
	}
	return text(clip(strings.TrimRight(strings.ToValidUTF8(out.String(), "�"), "\n")) + fmt.Sprintf("\n[exit %d]", status)), nil
}
