package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"strings"
)

// rexTool passes its arguments straight to the rex CLI with -S <server>, so
// the client uses Rex's own commands (rex --help) and nothing is translated.
// The CLI's connections go through the relay node: HTTPS_PROXY points at
// tsnet's SOCKS5 loopback proxy, which rex honours.
func (r *relay) rexTool() tool {
	return tool{
		name:        "rex",
		description: "Run the rex CLI against a Rex server on the tailnet: rex -S <server> <args...>. server is a host label from `rex hosts` (e.g. mac, oci) or a server address. Use args [\"--help\"] or [\"<command>\", \"--help\"] to read usage; new requires a managed label like rei-1a2b-build or claude-1a2b-build. Common commands: run, capture, send, list, kill, cp, api call. Output is the CLI's stdout and stderr with the exit status.",
		schema: schema([]string{"server", "args"}, map[string]any{
			"server": prop("string", "Host label (see `rex hosts` with server set to any host) or server address."),
			"args":   map[string]any{"type": "array", "items": str, "description": "Arguments after `rex -S <server>`, one per item."},
			"stdin":  prop("string", "Text for the CLI's standard input (for example the JSON for `api call`)."),
		}),
		run: r.rex,
	}
}

var str = map[string]any{"type": "string"}

// rexLabels maps a node's MagicDNS name to its label in `rex hosts`.
func (r *relay) rexLabels(ctx context.Context) map[string]string {
	out := map[string]string{}
	cmd, err := r.rexCmd(ctx, "hosts", "list", "--json")
	if err != nil {
		return out
	}
	raw, err := cmd.Output()
	if err != nil {
		return out
	}
	var doc struct {
		Hosts []struct {
			Host struct {
				Label     string   `json:"label"`
				Endpoints []string `json:"endpoints"`
			} `json:"host"`
		} `json:"hosts"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return out
	}
	for _, h := range doc.Hosts {
		for _, e := range h.Host.Endpoints {
			if u, err := url.Parse(e); err == nil && u.Hostname() != "" {
				out[strings.TrimSuffix(u.Hostname(), ".")] = h.Host.Label
			}
		}
	}
	return out
}

// rexCmd prepares the rex CLI with its connections routed through the relay node.
//
// --autostart=false: the CLI otherwise starts a missing local Rex server on
// the relay's host (OCI) as its own child, and that server, with every
// session and command it runs afterwards, inherits the SOCKS5 HTTPS_PROXY
// below. Programs that cannot use SOCKS5 (Bun: opencode) then cannot reach
// the internet from rex_exec, nor from Ama's own sessions on OCI. The relay
// reaches every server over the tailnet, where the host's login server
// starts a missing server in a clean environment.
func (r *relay) rexCmd(ctx context.Context, argv ...string) (*exec.Cmd, error) {
	addr, cred, _, err := r.ts.Loopback()
	if err != nil {
		return nil, fmt.Errorf("tsnet proxy: %w", err)
	}
	proxy := (&url.URL{Scheme: "socks5", User: url.UserPassword("tsnet", cred), Host: addr}).String()
	cmd := exec.CommandContext(ctx, r.rexBin, append([]string{"--autostart=false"}, argv...)...)
	cmd.Env = append(os.Environ(), "HTTPS_PROXY="+proxy, "HTTP_PROXY="+proxy, "NO_PROXY=", "REX_SERVER=")
	return cmd, nil
}

func (r *relay) rex(ctx context.Context, a args) ([]content, error) {
	server, err := a.need("server")
	if err != nil {
		return nil, err
	}
	list, ok := a["args"].([]any)
	if !ok {
		return nil, errors.New("args must be a list of strings")
	}
	if err := r.ensureAwake(ctx, server); err != nil {
		return nil, err
	}
	argv := []string{"-S", server, "--color", "never"}
	for _, v := range list {
		s, ok := v.(string)
		if !ok {
			return nil, errors.New("args must be a list of strings")
		}
		argv = append(argv, s)
	}
	if err := checkNewSession(argv[4:]); err != nil {
		return nil, err
	}
	if err := guardRex(ctx, argv[4:], a.str("stdin")); err != nil {
		return nil, err
	}
	cmd, err := r.rexCmd(ctx, argv...)
	if err != nil {
		return nil, err
	}
	if s := a.str("stdin"); s != "" {
		cmd.Stdin = strings.NewReader(s)
	}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err = cmd.Run()
	status := 0
	var ee *exec.ExitError
	switch {
	case ctx.Err() != nil:
		return nil, errors.New(clip(strings.ToValidUTF8(out.String(), "�")) + "\n[stopped: rex did not finish in time]")
	case errors.As(err, &ee):
		status = ee.ExitCode()
	case err != nil:
		return nil, err
	}
	return text(clip(strings.TrimRight(strings.ToValidUTF8(out.String(), "�"), "\n")) + fmt.Sprintf("\n[exit %d]", status)), nil
}
