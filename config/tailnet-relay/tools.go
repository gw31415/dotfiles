package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
	"golang.org/x/net/dns/dnsmessage"
	"tailscale.com/client/local"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

type relay struct {
	ts         *tsnet.Server
	lc         *local.Client
	knownHosts []string // known_hosts files ssh_exec checks host keys against, if any
	rexBin     string
	localRex   string
	wake       map[string]waker // Rex servers that are woken before a request when they do not answer (-wake)
}

func (r *relay) tools() []tool {
	return append([]tool{
		r.rexTool(),
		{
			name:        "peers",
			description: "List the nodes on the tailnet as the relay sees them: name, MagicDNS name, addresses, OS, tags, online state, connection (direct or DERP) and subnet routes, and how to operate each: rex_label (use the rex tool with that server) and tailscale_ssh (use ssh_exec with that host).",
			schema:      schema(nil, map[string]any{"online_only": prop("boolean", "Only list nodes that are online.")}),
			run:         r.peers,
		},
		{
			name:        "resolve",
			description: "Resolve a name with the tailnet's DNS (MagicDNS names, split DNS, then the public resolvers configured for the tailnet).",
			schema: schema([]string{"name"}, map[string]any{
				"name": prop("string", "Name to look up, e.g. `pi`, `pi.example.ts.net` or `example.com`."),
				"type": map[string]any{"type": "string", "enum": []string{"A", "AAAA", "CNAME", "TXT", "MX", "SRV", "PTR"}, "description": "Record type. Default: A and AAAA."},
			}),
			run: r.resolve,
		},
		{
			name:        "ping",
			description: "Check that a host is reachable from the relay. `tsmp` (default) and `disco` test the Tailscale path to a tailnet node and report direct or DERP; `icmp` pings through the node; `tcp` times a TCP connect to a port, which also works for hosts behind subnet routers.",
			schema: schema([]string{"host"}, map[string]any{
				"host":  prop("string", "MagicDNS name or IP."),
				"type":  map[string]any{"type": "string", "enum": []string{"tsmp", "disco", "icmp", "tcp"}, "description": "Kind of ping. Default tsmp."},
				"port":  prop("integer", "Port for type tcp. Default 22."),
				"count": prop("integer", "Number of pings, 1-10. Default 3."),
			}),
			run: r.ping,
		},
		{
			name:        "http_request",
			description: "Send an HTTP(S) request from the relay to a host on the tailnet and return the status, headers and body. Text bodies are returned as text, others as base64.",
			schema: schema([]string{"url"}, map[string]any{
				"url":                  prop("string", "Full URL, e.g. http://pi:8080/status. MagicDNS names work."),
				"method":               prop("string", "HTTP method. Default GET."),
				"headers":              map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string"}, "description": "Request headers."},
				"body":                 prop("string", "Request body as text."),
				"body_base64":          prop("string", "Request body as base64 (instead of body)."),
				"timeout_seconds":      prop("number", "Timeout, 1-50. Default 30."),
				"follow_redirects":     prop("boolean", "Follow redirects. Default false."),
				"insecure_skip_verify": prop("boolean", "Accept any TLS certificate (self-signed devices)."),
			}),
			run: r.httpRequest,
		},
		{
			name:        "ssh_exec",
			description: "Run one command over SSH on a tailnet host that authenticates by Tailscale identity (no key is used). For the Raspberry Pi use host iwd-homectl: it only runs the allow-listed commands, so send the command name and its arguments (e.g. `aircon status`, or `help` for the list); user is ignored there.",
			schema: schema([]string{"host", "command"}, map[string]any{
				"host":            prop("string", "MagicDNS name or IP, optionally host:port."),
				"user":            prop("string", "Remote user. Default agent."),
				"command":         prop("string", "Command line, run by the remote shell."),
				"stdin":           prop("string", "Text for the command's standard input."),
				"stdin_base64":    prop("string", "Standard input as base64 (for binary data, e.g. a PDF for `printer print`)."),
				"timeout_seconds": prop("number", "Timeout, 1-50. Default 45."),
			}),
			run: r.sshExec,
		},
		{
			name:        "tcp_check",
			description: "Check whether TCP ports on a host accept connections from the relay, and read the first bytes a server sends (an SSH or SMTP banner, for example).",
			schema: schema([]string{"host", "ports"}, map[string]any{
				"host":  prop("string", "MagicDNS name or IP."),
				"ports": map[string]any{"type": "array", "items": map[string]any{"type": "integer"}, "description": "Ports to try (at most 20)."},
			}),
			run: r.tcpCheck,
		},
	}, r.rexExtraTools()...)
}

// ─── peers ────────────────────────────────────────────────────────────────

func (r *relay) peers(ctx context.Context, a args) ([]content, error) {
	st, err := r.lc.Status(ctx)
	if err != nil {
		return nil, err
	}
	type node struct {
		Name       string   `json:"name"`
		DNSName    string   `json:"dns_name"`
		IPs        []string `json:"ips"`
		OS         string   `json:"os,omitempty"`
		Tags       []string `json:"tags,omitempty"`
		Online     bool     `json:"online"`
		Routes     []string `json:"subnet_routes,omitempty"`
		LastSeen   string   `json:"last_seen,omitempty"`
		ExitNode   bool     `json:"exit_node_option,omitempty"`
		Connection string   `json:"connection,omitempty"`
		RexLabel   string   `json:"rex_label,omitempty"`
		SSH        bool     `json:"tailscale_ssh,omitempty"`
	}
	rexLabels := r.rexLabels(ctx)
	var out []node
	for _, p := range st.Peer {
		if a.boolean("online_only") && !p.Online {
			continue
		}
		n := node{Name: p.HostName, DNSName: strings.TrimSuffix(p.DNSName, "."), OS: p.OS, Online: p.Online, ExitNode: p.ExitNodeOption}
		for _, ip := range p.TailscaleIPs {
			n.IPs = append(n.IPs, ip.String())
		}
		if p.Tags != nil {
			n.Tags = p.Tags.AsSlice()
		}
		if p.PrimaryRoutes != nil {
			for _, pr := range p.PrimaryRoutes.All() {
				n.Routes = append(n.Routes, pr.String())
			}
		}
		if !p.Online && !p.LastSeen.IsZero() {
			n.LastSeen = p.LastSeen.Format(time.RFC3339)
		}
		n.RexLabel = rexLabels[n.DNSName]
		n.SSH = len(p.SSH_HostKeys) > 0
		switch {
		case p.CurAddr != "":
			n.Connection = "direct " + p.CurAddr
		case p.Relay != "":
			n.Connection = "DERP " + p.Relay
		}
		out = append(out, n)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].DNSName < out[j].DNSName })
	self := map[string]any{"dns_name": strings.TrimSuffix(st.Self.DNSName, "."), "ips": st.Self.TailscaleIPs}
	if st.Self.Tags != nil {
		self["tags"] = st.Self.Tags.AsSlice()
	}
	return jsonText(map[string]any{"self": self, "peers": out}), nil
}

// ─── resolve ──────────────────────────────────────────────────────────────

// fqdn turns a short name (no dot) into a MagicDNS name, as a tailnet
// device's resolver would with its search domain.
func (r *relay) fqdn(ctx context.Context, name string) string {
	name = strings.TrimSuffix(name, ".")
	if !strings.Contains(name, ".") {
		if st, err := r.lc.StatusWithoutPeers(ctx); err == nil && st.CurrentTailnet != nil && st.CurrentTailnet.MagicDNSSuffix != "" {
			name += "." + st.CurrentTailnet.MagicDNSSuffix
		}
	}
	return name + "."
}

// query asks the tailnet's DNS. tsnet has no upstream resolver of its own,
// so names outside the tailnet fall back to this machine's resolver (A and
// AAAA only), and the answer says so.
func (r *relay) query(ctx context.Context, name, typ string) ([]string, error) {
	recs, err := r.queryTailnet(ctx, name, typ)
	if err == nil || (typ != "A" && typ != "AAAA") {
		return recs, err
	}
	ips, herr := net.DefaultResolver.LookupNetIP(ctx, map[string]string{"A": "ip4", "AAAA": "ip6"}[typ], strings.TrimSuffix(name, "."))
	if herr != nil {
		var dnsErr *net.DNSError
		if errors.As(herr, &dnsErr) && dnsErr.IsNotFound {
			return nil, nil
		}
		return nil, fmt.Errorf("%v; host resolver: %v", err, herr)
	}
	for _, ip := range ips {
		recs = append(recs, ip.Unmap().String()+" (host resolver)")
	}
	return recs, nil
}

func (r *relay) queryTailnet(ctx context.Context, name, typ string) ([]string, error) {
	raw, _, err := r.lc.QueryDNS(ctx, name, typ)
	if err != nil {
		return nil, err
	}
	var p dnsmessage.Parser
	h, err := p.Start(raw)
	if err != nil {
		return nil, err
	}
	if h.RCode != dnsmessage.RCodeSuccess {
		return nil, fmt.Errorf("%s %s: %v", name, typ, h.RCode)
	}
	if err := p.SkipAllQuestions(); err != nil {
		return nil, err
	}
	var out []string
	for {
		rh, err := p.AnswerHeader()
		if errors.Is(err, dnsmessage.ErrSectionDone) {
			break
		}
		if err != nil {
			return nil, err
		}
		var v string
		switch rh.Type {
		case dnsmessage.TypeA:
			b, err := p.AResource()
			if err != nil {
				return nil, err
			}
			v = netip.AddrFrom4(b.A).String()
		case dnsmessage.TypeAAAA:
			b, err := p.AAAAResource()
			if err != nil {
				return nil, err
			}
			v = netip.AddrFrom16(b.AAAA).String()
		case dnsmessage.TypeCNAME:
			b, err := p.CNAMEResource()
			if err != nil {
				return nil, err
			}
			v = "CNAME " + b.CNAME.String()
		case dnsmessage.TypeTXT:
			b, err := p.TXTResource()
			if err != nil {
				return nil, err
			}
			v = "TXT " + strconv.Quote(strings.Join(b.TXT, ""))
		case dnsmessage.TypeMX:
			b, err := p.MXResource()
			if err != nil {
				return nil, err
			}
			v = fmt.Sprintf("MX %d %s", b.Pref, b.MX)
		case dnsmessage.TypeSRV:
			b, err := p.SRVResource()
			if err != nil {
				return nil, err
			}
			v = fmt.Sprintf("SRV %d %d %d %s", b.Priority, b.Weight, b.Port, b.Target)
		case dnsmessage.TypePTR:
			b, err := p.PTRResource()
			if err != nil {
				return nil, err
			}
			v = "PTR " + b.PTR.String()
		default:
			if err := p.SkipAnswer(); err != nil {
				return nil, err
			}
			continue
		}
		out = append(out, fmt.Sprintf("%s (ttl %d)", v, rh.TTL))
	}
	return out, nil
}

func (r *relay) resolve(ctx context.Context, a args) ([]content, error) {
	name, err := a.need("name")
	if err != nil {
		return nil, err
	}
	types := []string{"A", "AAAA"}
	if t := a.str("type"); t != "" {
		types = []string{t}
	}
	name = r.fqdn(ctx, name)
	if strings.EqualFold(a.str("type"), "PTR") {
		if ip, err := netip.ParseAddr(strings.TrimSuffix(name, ".")); err == nil {
			name = reverseName(ip)
		}
	}
	var b strings.Builder
	for _, t := range types {
		recs, err := r.query(ctx, name, t)
		switch {
		case err != nil:
			fmt.Fprintf(&b, "%s %s: %v\n", name, t, err)
		case len(recs) == 0:
			fmt.Fprintf(&b, "%s %s: no records\n", name, t)
		default:
			for _, rec := range recs {
				fmt.Fprintf(&b, "%s %s: %s\n", name, t, rec)
			}
		}
	}
	return text(strings.TrimRight(b.String(), "\n")), nil
}

func reverseName(ip netip.Addr) string {
	if ip.Is4() {
		b := ip.As4()
		return fmt.Sprintf("%d.%d.%d.%d.in-addr.arpa.", b[3], b[2], b[1], b[0])
	}
	const hexd = "0123456789abcdef"
	b := ip.As16()
	var s strings.Builder
	for i := len(b) - 1; i >= 0; i-- {
		s.WriteByte(hexd[b[i]&0xf])
		s.WriteByte('.')
		s.WriteByte(hexd[b[i]>>4])
		s.WriteByte('.')
	}
	return s.String() + "ip6.arpa."
}

// lookup turns a host into an address the relay can reach: an IP as is,
// otherwise the first A (then AAAA) record from the tailnet's DNS.
func (r *relay) lookup(ctx context.Context, host string) (netip.Addr, error) {
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip, nil
	}
	for _, t := range []string{"A", "AAAA"} {
		recs, err := r.query(ctx, r.fqdn(ctx, host), t)
		if err != nil {
			continue
		}
		for _, rec := range recs {
			addr, _, _ := strings.Cut(rec, " ")
			if ip, err := netip.ParseAddr(addr); err == nil {
				return ip, nil
			}
		}
	}
	return netip.Addr{}, fmt.Errorf("cannot resolve %s", host)
}

// ─── ping / tcp_check ─────────────────────────────────────────────────────

func (r *relay) ping(ctx context.Context, a args) ([]content, error) {
	host, err := a.need("host")
	if err != nil {
		return nil, err
	}
	count, err := a.num("count", 3, 1, 10)
	if err != nil {
		return nil, err
	}
	ip, err := r.lookup(ctx, host)
	if err != nil {
		return nil, err
	}
	typ := a.str("type")
	var b strings.Builder
	ok := 0
	for i := 0; i < int(count); i++ {
		if i > 0 {
			time.Sleep(300 * time.Millisecond)
		}
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		switch typ {
		case "tcp":
			port, perr := a.num("port", 22, 1, 65535)
			if perr != nil {
				cancel()
				return nil, perr
			}
			start := time.Now()
			c, err := r.ts.Dial(pctx, "tcp", netip.AddrPortFrom(ip, uint16(port)).String())
			if err != nil {
				fmt.Fprintf(&b, "tcp %s:%d: %v\n", ip, int(port), err)
			} else {
				c.Close()
				ok++
				fmt.Fprintf(&b, "tcp %s:%d: connected in %s\n", ip, int(port), time.Since(start).Round(100*time.Microsecond))
			}
		default:
			pt := map[string]tailcfg.PingType{"": tailcfg.PingTSMP, "tsmp": tailcfg.PingTSMP, "disco": tailcfg.PingDisco, "icmp": tailcfg.PingICMP}[typ]
			if pt == "" {
				cancel()
				return nil, fmt.Errorf("unknown ping type %q", typ)
			}
			res, err := r.lc.Ping(pctx, ip, pt)
			switch {
			case err != nil:
				fmt.Fprintf(&b, "%s %s: %v\n", pt, ip, err)
			case res.Err != "":
				fmt.Fprintf(&b, "%s %s: %s\n", pt, ip, res.Err)
			default:
				ok++
				via := res.Endpoint
				if via == "" && res.DERPRegionCode != "" {
					via = "DERP " + res.DERPRegionCode
				}
				if via != "" {
					via = " via " + via
				}
				fmt.Fprintf(&b, "%s %s (%s, node %s): %.1f ms%s\n", pt, ip, res.NodeName, res.NodeIP, res.LatencySeconds*1000, via)
			}
		}
		cancel()
	}
	fmt.Fprintf(&b, "%d/%d succeeded", ok, int(count))
	return text(b.String()), nil
}

func (r *relay) tcpCheck(ctx context.Context, a args) ([]content, error) {
	host, err := a.need("host")
	if err != nil {
		return nil, err
	}
	list, _ := a["ports"].([]any)
	if len(list) == 0 || len(list) > 20 {
		return nil, errors.New("ports must list 1-20 ports")
	}
	ip, err := r.lookup(ctx, host)
	if err != nil {
		return nil, err
	}
	var b strings.Builder
	for _, v := range list {
		f, _ := v.(float64)
		if f < 1 || f > 65535 {
			return nil, fmt.Errorf("bad port %v", v)
		}
		addr := netip.AddrPortFrom(ip, uint16(f)).String()
		dctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		start := time.Now()
		c, err := r.ts.Dial(dctx, "tcp", addr)
		cancel()
		if err != nil {
			fmt.Fprintf(&b, "%s: closed or filtered (%v)\n", addr, err)
			continue
		}
		took := time.Since(start).Round(100 * time.Microsecond)
		c.SetReadDeadline(time.Now().Add(1500 * time.Millisecond))
		buf := make([]byte, 256)
		n, _ := c.Read(buf)
		c.Close()
		banner := ""
		if n > 0 {
			banner = " banner " + strconv.Quote(strings.ToValidUTF8(string(buf[:n]), "�"))
		}
		fmt.Fprintf(&b, "%s: open (%s)%s\n", addr, took, banner)
	}
	return text(strings.TrimRight(b.String(), "\n")), nil
}

// ─── http_request ─────────────────────────────────────────────────────────

func (r *relay) httpRequest(ctx context.Context, a args) ([]content, error) {
	rawURL, err := a.need("url")
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://") {
		return nil, errors.New("url must start with http:// or https://")
	}
	timeout, err := a.num("timeout_seconds", 30, 1, 50)
	if err != nil {
		return nil, err
	}
	method := strings.ToUpper(a.str("method"))
	if method == "" {
		method = http.MethodGet
	}
	var body io.Reader
	if b64 := a.str("body_base64"); b64 != "" {
		data, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			return nil, fmt.Errorf("body_base64: %w", err)
		}
		body = bytes.NewReader(data)
	} else if s := a.str("body"); s != "" {
		body = strings.NewReader(s)
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(timeout*float64(time.Second)))
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, err
	}
	if h, ok := a["headers"].(map[string]any); ok {
		for k, v := range h {
			s, ok := v.(string)
			if !ok {
				return nil, fmt.Errorf("header %s must be a string", k)
			}
			req.Header.Set(k, s)
		}
	}
	tr := &http.Transport{
		DialContext:         r.ts.Dial,
		TLSHandshakeTimeout: 10 * time.Second,
		TLSClientConfig:     &tls.Config{InsecureSkipVerify: a.boolean("insecure_skip_verify")},
		ForceAttemptHTTP2:   true,
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr}
	if !a.boolean("follow_redirects") {
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	if err != nil {
		return nil, fmt.Errorf("reading the body: %w", err)
	}
	truncated := len(data) > maxBody
	if truncated {
		data = data[:maxBody]
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%s %s\n", resp.Proto, resp.Status)
	keys := make([]string, 0, len(resp.Header))
	for k := range resp.Header {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		for _, v := range resp.Header[k] {
			fmt.Fprintf(&b, "%s: %s\n", k, v)
		}
	}
	b.WriteString("\n")
	if isText(resp.Header.Get("Content-Type"), data) {
		b.WriteString(clip(string(data)))
	} else {
		fmt.Fprintf(&b, "[%d bytes of binary body, base64]\n%s", len(data), clip(base64.StdEncoding.EncodeToString(data)))
	}
	if truncated {
		fmt.Fprintf(&b, "\n[body truncated at %d bytes]", maxBody)
	}
	return text(b.String()), nil
}

func isText(contentType string, data []byte) bool {
	ct := strings.ToLower(contentType)
	for _, t := range []string{"text/", "json", "xml", "javascript", "yaml", "x-www-form-urlencoded"} {
		if strings.Contains(ct, t) {
			return true
		}
	}
	if ct != "" && !strings.HasPrefix(ct, "application/octet-stream") {
		return false
	}
	return utf8.Valid(data) && !bytes.ContainsRune(data, 0)
}

// ─── ssh_exec ─────────────────────────────────────────────────────────────

func (r *relay) sshExec(ctx context.Context, a args) ([]content, error) {
	host, err := a.need("host")
	if err != nil {
		return nil, err
	}
	user := a.str("user")
	if user == "" {
		user = "agent"
	}
	command, err := a.need("command")
	if err != nil {
		return nil, err
	}
	timeout, err := a.num("timeout_seconds", 45, 1, 50)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(timeout*float64(time.Second)))
	defer cancel()

	h, port, err := net.SplitHostPort(host)
	if err != nil {
		h, port = host, "22"
	}
	ip, err := r.lookup(ctx, h)
	if err != nil {
		return nil, err
	}
	addr := net.JoinHostPort(ip.String(), port)

	// Tailscale SSH only: no key is offered. Its "none" method lets the
	// relay node in when the tailnet policy allows it.
	var auth []ssh.AuthMethod
	// The connection runs inside WireGuard to a node the coordination server
	// vouches for, so an unknown host key is accepted and reported; a
	// known_hosts file, when present, is enforced.
	var hostKeyNote string
	hostKeyCallback := func(_ string, _ net.Addr, key ssh.PublicKey) error {
		hostKeyNote = fmt.Sprintf("[host key %s %s not checked]", key.Type(), ssh.FingerprintSHA256(key))
		return nil
	}
	var files []string
	for _, f := range r.knownHosts {
		if _, err := os.Stat(f); err == nil {
			files = append(files, f)
		}
	}
	if len(files) > 0 {
		cb, err := knownhosts.New(files...)
		if err != nil {
			return nil, fmt.Errorf("known_hosts: %w", err)
		}
		hostKeyCallback = func(_ string, remote net.Addr, key ssh.PublicKey) error {
			// check under the name the caller used as well as the address
			if err := cb(knownhosts.Normalize(net.JoinHostPort(h, port)), remote, key); err == nil {
				return nil
			}
			return cb(addr, remote, key)
		}
	}
	conn, err := r.ts.Dial(ctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("connect %s: %w", addr, err)
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	sc, chans, reqs, err := ssh.NewClientConn(conn, addr, &ssh.ClientConfig{
		User:            user,
		Auth:            auth,
		HostKeyCallback: hostKeyCallback,
		Timeout:         15 * time.Second,
	})
	if err != nil {
		return nil, fmt.Errorf("ssh %s@%s: %w", user, h, err)
	}
	client := ssh.NewClient(sc, chans, reqs)
	defer client.Close()
	sess, err := client.NewSession()
	if err != nil {
		return nil, err
	}
	defer sess.Close()
	if s := a.str("stdin"); s != "" {
		sess.Stdin = strings.NewReader(s)
	}
	if s := a.str("stdin_base64"); s != "" {
		b, err := base64.StdEncoding.DecodeString(s)
		if err != nil {
			return nil, fmt.Errorf("stdin_base64: %w", err)
		}
		sess.Stdin = bytes.NewReader(b)
	}
	// stdout と stderr は別々の goroutine が書くので、1 つの Buffer を共有するなら鍵を掛ける
	// (掛けないと出力が消えることがある)。
	var out lockedBuffer
	sess.Stdout, sess.Stderr = &out, &out
	err = sess.Run(command)
	status := 0
	var ee *ssh.ExitError
	switch {
	case ctx.Err() != nil:
		return nil, errors.New(clip(strings.ToValidUTF8(out.String(), "�")) + "\n[stopped: the command did not finish in time]")
	case errors.As(err, &ee):
		status = ee.ExitStatus()
	case err != nil:
		return nil, fmt.Errorf("%s\n%w", clip(out.String()), err)
	}
	res := clip(strings.TrimRight(strings.ToValidUTF8(out.String(), "�"), "\n")) + fmt.Sprintf("\n[exit %d]", status)
	if hostKeyNote != "" {
		res += "\n" + hostKeyNote
	}
	return text(res), nil
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}
