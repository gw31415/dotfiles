package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

var errTimeout = errors.New("rex did not answer in time")

type rexCLI struct{ bin string }

// run calls the rex CLI and returns its exit code, stdout and stderr.
func (r rexCLI) run(stdin string, a ...string) (int, string, string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), callTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, r.bin, append([]string{"--color", "never"}, a...)...)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	err := cmd.Run()
	if ctx.Err() == context.DeadlineExceeded {
		return -1, out.String(), errb.String(), errTimeout
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode(), out.String(), errb.String(), nil
	}
	if err != nil {
		return -1, "", "", err
	}
	return 0, out.String(), errb.String(), nil
}

func (r rexCLI) ok(stdin string, a ...string) (string, error) {
	code, out, errOut, err := r.run(stdin, a...)
	if err != nil {
		return "", err
	}
	if code != 0 {
		msg := strings.TrimSpace(errOut)
		if msg == "" {
			msg = strings.TrimSpace(out)
		}
		if msg == "" {
			msg = fmt.Sprintf("rex exited with %d", code)
		}
		return "", errors.New(msg)
	}
	return out, nil
}

func expand(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, strings.TrimPrefix(p, "~"))
		}
	}
	return p
}

func (r rexCLI) apiList(a args) ([]content, error) {
	out, err := r.ok("", "api", "list", "--json")
	if err != nil {
		return nil, err
	}
	var doc struct {
		Methods []struct {
			Name        string `json:"name"`
			Description string `json:"description"`
		} `json:"methods"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		return nil, err
	}
	lines := make([]string, 0, len(doc.Methods))
	for _, m := range doc.Methods {
		lines = append(lines, m.Name+": "+m.Description)
	}
	return text(strings.Join(lines, "\n")), nil
}

func (r rexCLI) apiDescribe(a args) ([]content, error) {
	method, err := a.need("method")
	if err != nil {
		return nil, err
	}
	out, err := r.ok("", "api", "describe", method)
	if err != nil {
		return nil, err
	}
	return text(out), nil
}

func (r rexCLI) apiCall(a args) ([]content, error) {
	method, err := a.need("method")
	if err != nil {
		return nil, err
	}
	cmd := []string{"api", "call"}
	if s := a.str("session"); s != "" {
		cmd = append(cmd, "-s", s)
	}
	cmd = append(cmd, method, "-")
	payload := []byte("{}")
	if v, ok := a["args"]; ok && v != nil {
		if payload, err = json.Marshal(v); err != nil {
			return nil, err
		}
	}
	out, err := r.ok(string(payload), cmd...)
	if err != nil {
		return nil, err
	}
	return text(out), nil
}

// exec runs a command in a fresh session and waits for an exit marker on the
// terminal, because Rex gives back a screen, not a process result.
func (r rexCLI) exec(a args) ([]content, error) {
	command, err := a.need("command")
	if err != nil {
		return nil, err
	}
	wait := 30.0
	if v, ok := a["timeout_seconds"].(float64); ok {
		wait = v
	}
	wait = max(1, min(wait, (callTimeout-5*time.Second).Seconds()))
	label := a.str("label")
	if label == "" {
		label = "mcp-" + randHex(3)
	}
	marker := "__mcpbridge_exit_" + randHex(4)
	script := command + "\nprintf '\\n" + marker + ":%s\\n' \"$?\""
	cmd := []string{"new", label, "--json", "--keep-open"}
	if cwd := a.str("cwd"); cwd != "" {
		cmd = append(cmd, "--cwd", expand(cwd))
	}
	cmd = append(cmd, "--", "sh", "-c", script)
	if _, err := r.ok("", cmd...); err != nil {
		return nil, err
	}
	deadline := time.Now().Add(time.Duration(wait * float64(time.Second)))
	for {
		code, out, _, err := r.run("", "capture", "-s", label, "--trim", "--unwrap")
		if err != nil && !errors.Is(err, errTimeout) {
			return nil, err
		}
		if i := strings.LastIndex(out, marker+":"); err == nil && code == 0 && i >= 0 {
			status := "?"
			if f := strings.Fields(out[i+len(marker)+1:]); len(f) > 0 {
				status = f[0]
			}
			r.run("", "kill", label)
			return text(clip(strings.TrimRight(out[:i], "\n")) + "\n[exit " + status + "]"), nil
		}
		if !time.Now().Before(deadline) {
			return text(clip(out) + "\n[still running in session " + label + ": read it later with capture, remove it with kill]"), nil
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func target(a args, cmd []string) []string {
	if s := a.str("session"); s != "" {
		cmd = append(cmd, "-s", s)
	}
	if b := a.str("block"); b != "" {
		cmd = append(cmd, "-b", b)
	}
	return cmd
}

func (r rexCLI) capture(a args) ([]content, error) {
	out, err := r.ok("", target(a, []string{"capture", "--trim"})...)
	if err != nil {
		return nil, err
	}
	return text(clip(out)), nil
}

func (r rexCLI) send(a args) ([]content, error) {
	s, ok := a["text"].(string)
	if !ok {
		return nil, errors.New("missing argument: text")
	}
	if _, err := r.ok("", append(target(a, []string{"send"}), s)...); err != nil {
		return nil, err
	}
	return text("sent"), nil
}

func (r rexCLI) list(a args) ([]content, error) {
	out, err := r.ok("", "list")
	if err != nil {
		return nil, err
	}
	return text(out), nil
}

func (r rexCLI) kill(a args) ([]content, error) {
	session, err := a.need("session")
	if err != nil {
		return nil, err
	}
	if _, err := r.ok("", "kill", session); err != nil {
		return nil, err
	}
	return text("killed"), nil
}

func fileRead(a args) ([]content, error) {
	p, err := a.need("path")
	if err != nil {
		return nil, err
	}
	f, err := os.Open(expand(p))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxFile))
	if err != nil {
		return nil, err
	}
	if mt := mime.TypeByExtension(strings.ToLower(filepath.Ext(p))); strings.HasPrefix(mt, "image/") {
		mt, _, _ = strings.Cut(mt, ";")
		return []content{{"type": "image", "data": base64.StdEncoding.EncodeToString(data), "mimeType": mt}}, nil
	}
	return text(clip(strings.ToValidUTF8(string(data), "�"))), nil
}

func fileWrite(a args) ([]content, error) {
	p, err := a.need("path")
	if err != nil {
		return nil, err
	}
	p = expand(p)
	data := []byte(a.str("text"))
	if b64, ok := a["base64"].(string); ok {
		if data, err = base64.StdEncoding.DecodeString(b64); err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(p, data, 0o644); err != nil {
		return nil, err
	}
	return text(fmt.Sprintf("wrote %d bytes to %s", len(data), p)), nil
}

func rexServer(bin string) *server {
	r := rexCLI{bin}
	tools := []tool{
		{"api_list", "List every method of the Rex server API with a one-line description.", schema(nil, nil), r.apiList},
		{"api_describe", "Show one Rex API method's input schema, examples and rules.", schema([]string{"method"}, map[string]any{"method": str}), r.apiDescribe},
		{"api_call", "Call any Rex API method. args is the method's JSON object. session (ID or label) attaches to that session first.",
			schema([]string{"method"}, map[string]any{"method": str, "args": map[string]any{"type": "object"}, "session": str}), r.apiCall},
		{"exec", "Run a shell command (sh -c) in a new Rex session and return its terminal output and exit status. If it outlives timeout_seconds (max 45) the session is kept: read it later with capture.",
			schema([]string{"command"}, map[string]any{"command": str, "cwd": str, "timeout_seconds": map[string]any{"type": "integer"}, "label": str}), r.exec},
		{"capture", "Read a terminal's screen and scrollback as text.", schema(nil, map[string]any{"session": str, "block": str}), r.capture},
		{"send", "Type text into a terminal (include \\n to press Enter).", schema([]string{"text"}, map[string]any{"text": str, "session": str, "block": str}), r.send},
		{"list", "List Rex sessions.", schema(nil, nil), r.list},
		{"kill", "Kill a Rex session by label or ID.", schema([]string{"session"}, map[string]any{"session": str}), r.kill},
		{"file_read", "Read a file on this machine. Images come back as images, everything else as text.", schema([]string{"path"}, map[string]any{"path": str}), fileRead},
		{"file_write", "Write a file on this machine from text or base64.", schema([]string{"path"}, map[string]any{"path": str, "text": str, "base64": str}), fileWrite},
	}
	return &server{
		instructions: "Operates the Rex terminal multiplexer on this machine. Do not touch sessions you did not create, and remove the sessions and temporary files you made when you are done.",
		tools:        func() []tool { return tools },
	}
}
