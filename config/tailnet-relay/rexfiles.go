package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"mime"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// 1 回の呼び出しで済む道具。rex の CLI そのもの (rex 道具) でもできるが、
// 出力と終了コードを 1 回で受け取ることと、画像を画像のまま見ることは CLI だけではできない。

const maxFile = 8 << 20

func (r *relay) rexExtraTools() []tool {
	server := prop("string", "Host label from `rex hosts` (e.g. mac, oci) or a server address.")
	return []tool{
		{
			name:        "rex_exec",
			description: "Run a shell command (sh -c) in a new Rex session on a tailnet host and return its terminal output and exit status. If it outlives timeout_seconds (max 45) the session is kept: read it later with the rex tool (capture -s <label>) and remove it with kill.",
			schema: schema([]string{"server", "command"}, map[string]any{
				"server":          server,
				"command":         prop("string", "Shell command, run with sh -c in the login environment."),
				"cwd":             prop("string", "Working directory (default: home)."),
				"label":           prop("string", "Session label (default: a random mcp-xxxxxx)."),
				"timeout_seconds": prop("number", "How long to wait for it to finish (default 30, max 45)."),
			}),
			run: r.rexExec,
		},
		{
			name:        "rex_file_read",
			description: "Read a file on a tailnet host that runs Rex (copied with rex cp). Images come back as images, everything else as text. Paths are relative to the home directory unless absolute.",
			schema:      schema([]string{"server", "path"}, map[string]any{"server": server, "path": prop("string", "Path on that host.")}),
			run:         r.rexFileRead,
		},
		{
			name:        "rex_file_write",
			description: "Write a file on a tailnet host that runs Rex, from text or base64 (copied with rex cp; the directory must exist).",
			schema: schema([]string{"server", "path"}, map[string]any{
				"server": server,
				"path":   prop("string", "Path on that host."),
				"text":   prop("string", "Content as text."),
				"base64": prop("string", "Content as base64 (instead of text)."),
			}),
			run: r.rexFileWrite,
		},
	}
}

// rexRun runs `rex -S server argv...` through the relay node and returns the exit status and combined output.
func (r *relay) rexRun(ctx context.Context, server, stdin string, argv ...string) (int, string, error) {
	cmd, err := r.rexCmd(ctx, append([]string{"-S", server, "--color", "never"}, argv...)...)
	if err != nil {
		return 0, "", err
	}
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err = cmd.Run()
	var ee *exec.ExitError
	switch {
	case ctx.Err() != nil:
		return 0, out.String(), errors.New("rex did not finish in time")
	case errors.As(err, &ee):
		return ee.ExitCode(), out.String(), nil
	case err != nil:
		return 0, out.String(), err
	}
	return 0, out.String(), nil
}

func (r *relay) rexOK(ctx context.Context, server string, argv ...string) (string, error) {
	code, out, err := r.rexRun(ctx, server, "", argv...)
	if err == nil && code != 0 {
		err = fmt.Errorf("rex %s: exit %d: %s", argv[0], code, strings.TrimSpace(out))
	}
	return out, err
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// rexExec starts the command in a fresh session and waits for an exit marker on
// the terminal, because Rex gives back a screen, not a process result.
func (r *relay) rexExec(ctx context.Context, a args) ([]content, error) {
	server, err := a.need("server")
	if err != nil {
		return nil, err
	}
	command, err := a.need("command")
	if err != nil {
		return nil, err
	}
	wait := 30.0
	if v, ok := a["timeout_seconds"].(float64); ok {
		wait = v
	}
	wait = max(1, min(wait, 45))
	label := a.str("label")
	if label == "" {
		label = "mcp-" + randHex(3)
	}
	marker := "__relay_exit_" + randHex(4)
	script := command + "\nprintf '\\n" + marker + ":%s\\n' \"$?\""
	argv := []string{"new", label, "--json", "--keep-open"}
	if cwd := a.str("cwd"); cwd != "" {
		argv = append(argv, "--cwd", cwd)
	}
	argv = append(argv, "--", "sh", "-c", script)
	if _, err := r.rexOK(ctx, server, argv...); err != nil {
		return nil, err
	}
	deadline := time.Now().Add(time.Duration(wait * float64(time.Second)))
	for {
		code, out, err := r.rexRun(ctx, server, "", "capture", "-s", label, "--trim", "--unwrap")
		if err != nil {
			return nil, err
		}
		if i := strings.LastIndex(out, marker+":"); code == 0 && i >= 0 {
			status := "?"
			if f := strings.Fields(out[i+len(marker)+1:]); len(f) > 0 {
				status = f[0]
			}
			r.rexRun(ctx, server, "", "kill", label)
			return text(clip(strings.TrimRight(strings.ToValidUTF8(out[:i], "�"), "\n")) + "\n[exit " + status + "]"), nil
		}
		if !time.Now().Before(deadline) {
			return text(clip(strings.ToValidUTF8(out, "�")) + "\n[still running in session " + label + ": read it later with the rex tool (capture -s " + label + "), remove it with kill]"), nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(300 * time.Millisecond):
		}
	}
}

func (r *relay) rexFileRead(ctx context.Context, a args) ([]content, error) {
	server, err := a.need("server")
	if err != nil {
		return nil, err
	}
	p, err := a.need("path")
	if err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp("", "relay-read-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	if _, err := r.rexOK(ctx, server, "cp", ":"+p, dir+"/"); err != nil {
		return nil, err
	}
	local := filepath.Join(dir, filepath.Base(p))
	st, err := os.Stat(local)
	if err != nil {
		return nil, err
	}
	if st.IsDir() {
		return nil, fmt.Errorf("%s is a directory", p)
	}
	if st.Size() > maxFile {
		return nil, fmt.Errorf("%s is %d bytes; at most %d are read", p, st.Size(), maxFile)
	}
	data, err := os.ReadFile(local)
	if err != nil {
		return nil, err
	}
	if mt := mime.TypeByExtension(strings.ToLower(filepath.Ext(p))); strings.HasPrefix(mt, "image/") {
		mt, _, _ = strings.Cut(mt, ";")
		return []content{{"type": "image", "data": base64.StdEncoding.EncodeToString(data), "mimeType": mt}}, nil
	}
	return text(clip(strings.ToValidUTF8(string(data), "�"))), nil
}

func (r *relay) rexFileWrite(ctx context.Context, a args) ([]content, error) {
	server, err := a.need("server")
	if err != nil {
		return nil, err
	}
	p, err := a.need("path")
	if err != nil {
		return nil, err
	}
	data := []byte(a.str("text"))
	if b64, ok := a["base64"].(string); ok && b64 != "" {
		if data, err = base64.StdEncoding.DecodeString(b64); err != nil {
			return nil, err
		}
	}
	dir, err := os.MkdirTemp("", "relay-write-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	local := filepath.Join(dir, filepath.Base(p))
	if err := os.WriteFile(local, data, 0o644); err != nil {
		return nil, err
	}
	if _, err := r.rexOK(ctx, server, "cp", local, ":"+p); err != nil {
		return nil, err
	}
	return text(fmt.Sprintf("wrote %d bytes to %s:%s", len(data), server, p)), nil
}
