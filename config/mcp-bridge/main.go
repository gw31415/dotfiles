// mcp-bridge: a small stateless MCP server (Streamable HTTP) that exposes one
// machine to the Cloudflare MCP portal.
//
//	mcp-bridge rex   expose the local Rex server (every tool shells out to `rex`)
//	mcp-bridge gate  expose the allow-listed commands in a directory (the Pi)
//
// Nothing is kept between requests: all state lives in Rex or in the commands.
// It listens on this machine's Tailscale address and requires a bearer token,
// read from a file that is not in the repository.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	callTimeout = 50 * time.Second // the portal cuts a tool call at 60 s
	maxText     = 200_000
	maxFile     = 8_000_000
	maxBody     = 32 << 20
	version     = "0.1.0"
)

var protocols = []string{"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"}

type args map[string]any

func (a args) str(key string) string {
	s, _ := a[key].(string)
	return s
}

func (a args) need(key string) (string, error) {
	s, ok := a[key].(string)
	if !ok || s == "" {
		return "", fmt.Errorf("missing argument: %s", key)
	}
	return s, nil
}

type content = map[string]any

func text(s string) []content { return []content{{"type": "text", "text": s}} }

type tool struct {
	name, description string
	schema            map[string]any
	run               func(args) ([]content, error)
}

// server is what a mode provides: its tools (listed on every request, so a
// mode may read them from disk) and the instructions shown to the client.
type server struct {
	name         string
	instructions string
	tools        func() []tool
	token        string
	trusted      map[string]bool // tailnet node names let in without the token
}

func schema(required []string, props map[string]any) map[string]any {
	if required == nil {
		required = []string{}
	}
	if props == nil {
		props = map[string]any{}
	}
	return map[string]any{"type": "object", "properties": props, "required": required}
}

var str = map[string]any{"type": "string"}

func clip(s string) string {
	r := []rune(s)
	if len(r) <= maxText {
		return s
	}
	return string(r[len(r)-maxText:]) + fmt.Sprintf("\n[truncated: only the last %d characters are shown]", maxText)
}

func randHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

type request struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

// handle answers one JSON-RPC message; nil means it was a notification.
func (s *server) handle(req request) map[string]any {
	if len(req.ID) == 0 || string(req.ID) == "null" {
		return nil
	}
	ok := func(result any) map[string]any {
		return map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result}
	}
	fail := func(code int, msg string) map[string]any {
		return map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": code, "message": msg}}
	}
	switch req.Method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		json.Unmarshal(req.Params, &p)
		v := protocols[0]
		for _, known := range protocols {
			if known == p.ProtocolVersion {
				v = known
			}
		}
		return ok(map[string]any{
			"protocolVersion": v,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "mcp-bridge-" + s.name, "version": version},
			"instructions":    s.instructions,
		})
	case "ping":
		return ok(map[string]any{})
	case "tools/list":
		list := []map[string]any{}
		for _, t := range s.tools() {
			list = append(list, map[string]any{"name": t.name, "description": t.description, "inputSchema": t.schema})
		}
		return ok(map[string]any{"tools": list})
	case "tools/call":
		var p struct {
			Name      string `json:"name"`
			Arguments args   `json:"arguments"`
		}
		json.Unmarshal(req.Params, &p)
		for _, t := range s.tools() {
			if t.name != p.Name {
				continue
			}
			if p.Arguments == nil {
				p.Arguments = args{}
			}
			c, err := t.run(p.Arguments)
			if err != nil {
				return ok(map[string]any{"content": text(err.Error()), "isError": true})
			}
			return ok(map[string]any{"content": c, "isError": false})
		}
		return fail(-32602, "unknown tool")
	}
	return fail(-32601, "method not found")
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	status := http.StatusOK
	defer func() { log.Printf("%s %s %s %d", r.RemoteAddr, r.Method, r.URL.Path, status) }()
	reply := func(code int, body any) {
		status = code
		if body == nil {
			w.WriteHeader(code)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(body)
	}
	if r.URL.Path != "/mcp" {
		reply(http.StatusNotFound, nil)
		return
	}
	if r.Method != http.MethodPost {
		reply(http.StatusMethodNotAllowed, nil)
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+s.token)) != 1 && !s.trustedPeer(r.RemoteAddr) {
		reply(http.StatusUnauthorized, nil)
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		reply(http.StatusBadRequest, nil)
		return
	}
	if trimmed := bytes.TrimSpace(raw); len(trimmed) > 0 && trimmed[0] == '[' {
		var batch []request
		if json.Unmarshal(raw, &batch) != nil {
			reply(http.StatusBadRequest, nil)
			return
		}
		out := []map[string]any{}
		for _, req := range batch {
			if res := s.handle(req); res != nil {
				out = append(out, res)
			}
		}
		if len(out) == 0 {
			reply(http.StatusAccepted, nil)
			return
		}
		reply(http.StatusOK, out)
		return
	}
	var req request
	if json.Unmarshal(raw, &req) != nil {
		reply(http.StatusBadRequest, nil)
		return
	}
	if res := s.handle(req); res != nil {
		reply(http.StatusOK, res)
		return
	}
	reply(http.StatusAccepted, nil)
}

// trustedPeer asks Tailscale which node is calling (the address is a
// tailnet address, as this server only listens on one) and lets it in if it
// is one of the -trust-node names: the tailnet-relay node needs no token.
func (s *server) trustedPeer(remote string) bool {
	if len(s.trusted) == 0 {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "tailscale", "whois", "--json", remote).Output()
	if err != nil {
		return false
	}
	var who struct {
		Node struct {
			Name         string
			ComputedName string
		}
	}
	if json.Unmarshal(out, &who) != nil {
		return false
	}
	short, _, _ := strings.Cut(who.Node.Name, ".")
	return s.trusted[short] || s.trusted[strings.TrimSuffix(who.Node.Name, ".")]
}

// tailscaleIP asks the local tailscale CLI for this machine's IPv4 address.
func tailscaleIP() (string, error) {
	out, err := exec.Command("tailscale", "ip", "-4").Output()
	if err != nil {
		return "", fmt.Errorf("tailscale ip -4: %w", err)
	}
	ip, _, _ := strings.Cut(strings.TrimSpace(string(out)), "\n")
	if net.ParseIP(ip) == nil {
		return "", fmt.Errorf("tailscale ip -4: unexpected output %q", ip)
	}
	return ip, nil
}

func readToken(path string) (string, error) {
	if path == "" {
		dir, err := os.UserConfigDir()
		if home, herr := os.UserHomeDir(); herr == nil {
			dir, err = filepath.Join(home, ".config"), nil // same place on macOS and Linux
		}
		if err != nil {
			return "", err
		}
		path = filepath.Join(dir, "mcp-bridge", "token")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(string(b))
	if len(token) < 32 {
		return "", errors.New(path + ": the token must be at least 32 characters")
	}
	return token, nil
}

func main() {
	log.SetFlags(0)
	if len(os.Args) < 2 || (os.Args[1] != "rex" && os.Args[1] != "gate") {
		log.Fatal("usage: mcp-bridge {rex|gate} [flags]")
	}
	mode := os.Args[1]
	fs := flag.NewFlagSet("mcp-bridge "+mode, flag.ExitOnError)
	listen := fs.String("listen", "", "address to listen on (default: this machine's Tailscale IPv4, port 8809)")
	tokenFile := fs.String("token-file", "", "file holding the bearer token (default: ~/.config/mcp-bridge/token)")
	host, _ := os.Hostname()
	name := fs.String("name", host, "name reported to the MCP client")
	instructionsFile := fs.String("instructions", "", "file whose text replaces the default server instructions")
	rexBin := fs.String("rex", "rex", "rex mode: path of the rex CLI")
	trust := fs.String("trust-node", "", "comma-separated tailnet node names that may call without the token (asked of `tailscale whois`)")
	dir := fs.String("dir", "/usr/local/lib/agent/bin", "gate mode: directory of the allowed commands")
	fs.Parse(os.Args[2:])

	token, err := readToken(*tokenFile)
	if err != nil {
		log.Fatal(err)
	}
	var s *server
	if mode == "rex" {
		s = rexServer(*rexBin)
	} else {
		s = gateServer(*dir)
	}
	s.name, s.token = *name, token
	s.trusted = map[string]bool{}
	for _, n := range strings.Split(*trust, ",") {
		if n = strings.TrimSpace(n); n != "" {
			s.trusted[n] = true
		}
	}
	if *instructionsFile != "" {
		b, err := os.ReadFile(*instructionsFile)
		if err != nil {
			log.Fatal(err)
		}
		s.instructions = string(b)
	}
	if *listen == "" {
		ip, err := tailscaleIP()
		if err != nil {
			log.Fatal(err)
		}
		*listen = net.JoinHostPort(ip, "8809")
	}
	log.Printf("mcp-bridge %s (%s) listening on %s", mode, s.name, *listen)
	log.Fatal(http.ListenAndServe(*listen, s))
}
