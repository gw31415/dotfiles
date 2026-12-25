// tailnet-relay: a small stateless MCP server (Streamable HTTP) that reaches
// into the tailnet for clients that are not on it (claude.ai, through the
// Cloudflare MCP portal).
//
// The relay joins the tailnet as its own node (tsnet, userspace, no root), so
// what it can reach is decided by the Tailscale policy for that node's tag,
// not by the machine it runs on. Every outgoing connection (HTTP, SSH, TCP,
// ping, DNS) goes through that node.
//
// The MCP entrance listens only on the relay node itself, so Tailscale
// decides who may call it: whoever the policy lets reach the relay's port,
// and, with -cap, only callers the policy grants that app capability.
// There is no token. The caller Tailscale sees is the node
// that forwards the request (the Cloudflare Tunnel replica), so the people
// behind it are authenticated by the MCP portal in front of that tunnel.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

const (
	callTimeout = 50 * time.Second // the portal cuts a tool call at 60 s
	maxText     = 200_000
	maxBody     = 8 << 20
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

// num reads a JSON number argument, or def when it is absent.
func (a args) num(key string, def, min, max float64) (float64, error) {
	v, ok := a[key]
	if !ok || v == nil {
		return def, nil
	}
	f, ok := v.(float64)
	if !ok {
		return 0, fmt.Errorf("%s must be a number", key)
	}
	if f < min || f > max {
		return 0, fmt.Errorf("%s must be between %g and %g", key, min, max)
	}
	return f, nil
}

func (a args) boolean(key string) bool {
	b, _ := a[key].(bool)
	return b
}

type content = map[string]any

func text(s string) []content { return []content{{"type": "text", "text": s}} }

func jsonText(v any) []content {
	b, _ := json.MarshalIndent(v, "", "  ")
	return text(clip(string(b)))
}

type tool struct {
	name, description string
	schema            map[string]any
	run               func(context.Context, args) ([]content, error)
}

type server struct {
	skills bool
	name  string
	lc    *local.Client
	cap   tailcfg.PeerCapability // required of callers; empty: the policy's reachability alone
	tools []tool
	// authorize names the caller and says whether it may call; tests replace it.
	authorize func(*http.Request) (string, bool)
}

const instructions = "Reaches machines on the owner's tailnet from outside it. The relay is its own tailnet node; the Tailscale policy decides which hosts and ports it can reach, so a refused or timed-out connection may mean the policy does not allow it. Hosts can be MagicDNS names (short or full), tailnet IPs or addresses behind subnet routers. Start with `peers` to see what is there. The Mac runs one iOS simulator at a time: lease it with simlock (no approval needed; `simlock instructions` on the Mac explains it). Commands that drive a simulator around simlock are refused, and may be sent with the prefix the refusal names only after the user has approved that command."

func (s *server) allTools(context.Context) []tool { return s.tools }

func schema(required []string, props map[string]any) map[string]any {
	if required == nil {
		required = []string{}
	}
	return map[string]any{"type": "object", "properties": props, "required": required}
}

func prop(typ, desc string) map[string]any { return map[string]any{"type": typ, "description": desc} }

func clip(s string) string {
	r := []rune(s)
	if len(r) <= maxText {
		return s
	}
	return string(r[:maxText]) + fmt.Sprintf("\n[truncated: only the first %d characters are shown]", maxText)
}

type request struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

// handle answers one JSON-RPC message; nil means it was a notification.
func (s *server) handle(ctx context.Context, req request) map[string]any {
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
	case "skills/list", "skills/get", "resources/list", "resources/read":
        if !s.skills { return fail(-32601,"Method not found") }
        out,err:=skillRPC(ctx,req.Method,req.Params)
        if err!=nil {return fail(-32602,"Unavailable skill resource")}
        return ok(out)
    case "initialize":
        caps:=map[string]any{"tools":map[string]any{}}
        if s.skills {
            caps["extensions"]=map[string]any{"io.modelcontextprotocol/skills":map[string]any{}}
            caps["resources"]=map[string]any{}
        }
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
			"capabilities":    caps,
			"serverInfo":      map[string]any{"name": s.name, "version": version},
			"instructions":    instructions,
		})
	case "ping":
		return ok(map[string]any{})
	case "tools/list":
		list := []map[string]any{}
		for _, t := range s.allTools(ctx) {
			list = append(list, map[string]any{"name": t.name, "description": t.description, "inputSchema": t.schema})
		}
		return ok(map[string]any{"tools": list})
	case "tools/call":
		var p struct {
			Name      string `json:"name"`
			Arguments args   `json:"arguments"`
		}
		json.Unmarshal(req.Params, &p)
		for _, t := range s.allTools(ctx) {
			if t.name != p.Name {
				continue
			}
			if p.Arguments == nil {
				p.Arguments = args{}
			}
			ctx, cancel := context.WithTimeout(ctx, callTimeout)
			defer cancel()
			start := time.Now()
			c, err := t.run(ctx, p.Arguments)
			log.Printf("tool %s (%s): %v", t.name, time.Since(start).Round(time.Millisecond), errOrOK(err))
			if err != nil {
				return ok(map[string]any{"content": text(err.Error()), "isError": true})
			}
			return ok(map[string]any{"content": c, "isError": false})
		}
		return fail(-32602, "unknown tool")
	}
	return fail(-32601, "method not found")
}

func errOrOK(err error) any {
	if err == nil {
		return "ok"
	}
	return err
}

// caller asks Tailscale who is on the other end and whether the policy
// grants it the capability.
func (s *server) caller(r *http.Request) (string, bool) {
	who, err := s.lc.WhoIs(r.Context(), r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr + " (unknown: " + err.Error() + ")", false
	}
	name := r.RemoteAddr
	if who.Node != nil {
		name = strings.TrimSuffix(who.Node.Name, ".")
	}
	if who.UserProfile != nil && who.Node != nil && !who.Node.IsTagged() {
		name += " (" + who.UserProfile.LoginName + ")"
	}
	return name, s.cap == "" || who.CapMap.HasCapability(s.cap)
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	status := http.StatusOK
	from := r.RemoteAddr
	defer func() { log.Printf("%s %s %s %d", from, r.Method, r.URL.Path, status) }()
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
	name, allowed := s.authorize(r)
	from = name
	if !allowed {
		reply(http.StatusForbidden, nil)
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
			if res := s.handle(r.Context(), req); res != nil {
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
	if res := s.handle(r.Context(), req); res != nil {
		reply(http.StatusOK, res)
		return
	}
	reply(http.StatusAccepted, nil)
}

func readSecret(path string, min int) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	v := strings.TrimSpace(string(b))
	if len(v) < min {
		return "", fmt.Errorf("%s: must be at least %d characters", path, min)
	}
	return v, nil
}

func homeDir(parts ...string) string {
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatal(err)
	}
	return filepath.Join(append([]string{home}, parts...)...)
}

func main() {
	log.SetFlags(0)
	conf := homeDir(".config", "tailnet-relay")
	port := flag.Int("port", 8810, "port of the MCP entrance on the relay node")
	local := flag.String("local", "", "also serve the MCP entrance on this local address (e.g. 127.0.0.1:8810) for a Cloudflare Tunnel; with -access-team and -access-aud, only requests carrying a valid Access token are answered")
	accessTeam := flag.String("access-team", "", "Cloudflare Access team domain (x.cloudflareaccess.com) whose tokens the local entrance requires")
	accessAud := flag.String("access-aud", "", "AUD tag of the Access application in front of the local entrance")
	capName := flag.String("cap", "", "app capability the policy must grant a caller, e.g. github.com/gw31415/dotfiles/cap/tailnet-relay (empty: anyone the policy lets reach the port)")
	authKeyFile := flag.String("authkey-file", filepath.Join(conf, "authkey"), "file holding a Tailscale auth key; only read while the node is not logged in yet (TS_AUTHKEY works too)")
	stateDir := flag.String("state", homeDir(".local", "share", "tailnet-relay"), "directory for the relay node's Tailscale state")
	hostname := flag.String("hostname", "tailnet-relay", "the relay node's name on the tailnet")
	tags := flag.String("tags", "", "comma-separated tags the relay node advertises, e.g. tag:mcp-relay (the policy needs tagOwners for them)")
	knownHosts := flag.String("known-hosts", "", "comma-separated known_hosts files ssh_exec checks host keys against (empty: accept and report the host key; the connection already runs inside WireGuard)")
	localRex := flag.String("local-rex", "", "exact Rex label sharing this machine and user, for local command logs only")
	rexBin := flag.String("rex", "rex", "path of the rex CLI")
	wakeSpec := flag.String("wake", "", "Rex servers to wake before a request when they do not answer, as server=ssh-host:command, comma-separated (e.g. mac=iwd-homectl:wake-mac)")
	verbose := flag.Bool("verbose", false, "print tsnet's own logs")
	flag.Parse()

	if err := os.MkdirAll(*stateDir, 0o700); err != nil {
		log.Fatal(err)
	}
	ts := &tsnet.Server{
		Dir:      *stateDir,
		Hostname: *hostname,
		UserLogf: log.Printf,
		Logf:     func(string, ...any) {},
	}
	if *tags != "" {
		ts.AdvertiseTags = strings.Split(*tags, ",")
	}
	if *verbose {
		ts.Logf = log.Printf
	}
	if os.Getenv("TS_AUTHKEY") == "" && os.Getenv("TS_AUTH_KEY") == "" {
		if key, err := readSecret(*authKeyFile, 10); err == nil {
			ts.AuthKey = key
		} else if !errors.Is(err, os.ErrNotExist) {
			log.Fatal(err)
		}
	}
	defer ts.Close()

	// Waits as long as it takes: on first run without an auth key, until
	// someone opens the login URL printed above.
	st, err := ts.Up(context.Background())
	if err != nil {
		log.Fatalf("tsnet: %v", err)
	}
	log.Printf("relay node %s %v", st.Self.DNSName, st.Self.TailscaleIPs)

	lc, err := ts.LocalClient()
	if err != nil {
		log.Fatal(err)
	}
	wake, err := parseWake(*wakeSpec)
	if err != nil {
		log.Fatal(err)
	}
	r := &relay{ts: ts, lc: lc, knownHosts: strings.FieldsFunc(*knownHosts, func(c rune) bool { return c == ',' }), rexBin: *rexBin, localRex: *localRex, wake: wake}
	s := &server{name: "tailnet-relay", lc: lc, cap: tailcfg.PeerCapability(*capName), tools: r.tools()}
	s.authorize = s.caller

	ln, err := ts.Listen("tcp", fmt.Sprintf(":%d", *port))
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("tailnet-relay %s listening on %s:%d (capability %q)", version, strings.TrimSuffix(st.Self.DNSName, "."), *port, *capName)
	if *local != "" {
		ls := *s // same tools, but callers are vouched for by Cloudflare Access instead of Tailscale
		switch {
		case *accessTeam != "" && *accessAud != "":
			ls.authorize = newAccessVerifier(*accessTeam, *accessAud).authorize
                    ls.tools = append(ls.tools, openUsageTool())
			ls.tools = append(ls.tools, photoTools()...)
			ls.skills = true
			ls.tools = append(ls.tools, skillTools()...)
		case *accessTeam == "" && *accessAud == "":
			ls.authorize = func(r *http.Request) (string, bool) { return "local " + r.RemoteAddr, true }
		default:
			log.Fatal("-access-team and -access-aud go together")
		}
		hl, err := net.Listen("tcp", *local)
		if err != nil {
			log.Fatal(err)
		}
		log.Printf("also listening on %s (Access %s)", hl.Addr(), *accessTeam)
		go func() { log.Fatal(http.Serve(hl, &ls)) }()
	}
	log.Fatal(http.Serve(ln, s))
}
