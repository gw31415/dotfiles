package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// upstream is another MCP server on the tailnet (each machine's mcp-bridge)
// whose tools the relay passes through under "<name>_". The relay reaches it
// as its own tailnet node and sends no token: the upstream decides by asking
// Tailscale who is calling.
type upstream struct {
	name, url string
	client    *http.Client

	mu           sync.Mutex
	session      string // Mcp-Session-Id, for servers that keep sessions
	inited       bool
	tools        []map[string]any
	instructions string
	listed       time.Time
}

func parseUpstreams(spec string, client *http.Client) ([]*upstream, error) {
	var ups []*upstream
	for _, item := range strings.Split(spec, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		name, url, ok := strings.Cut(item, "=")
		if !ok || name == "" || !strings.HasPrefix(url, "http") {
			return nil, fmt.Errorf("upstream %q: want name=http://host:port/mcp", item)
		}
		ups = append(ups, &upstream{name: name, url: url, client: client})
	}
	return ups, nil
}

// rpc sends one JSON-RPC request (or a notification when id is nil) and
// returns the result. It takes the answer as JSON or as an SSE stream.
func (u *upstream) rpc(ctx context.Context, method string, params any, id any) (json.RawMessage, error) {
	msg := map[string]any{"jsonrpc": "2.0", "method": method}
	if params != nil {
		msg["params"] = params
	}
	if id != nil {
		msg["id"] = id
	}
	body, _ := json.Marshal(msg)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if u.session != "" {
		req.Header.Set("Mcp-Session-Id", u.session)
	}
	resp, err := u.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if s := resp.Header.Get("Mcp-Session-Id"); s != "" {
		u.session = s
	}
	if resp.StatusCode == http.StatusNotFound && u.session != "" {
		u.session, u.inited = "", false // the session expired; start over next time
	}
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("%s: HTTP %s", u.name, resp.Status)
	}
	if id == nil {
		return nil, nil
	}
	var raw []byte
	if strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(make([]byte, 1<<20), maxBody)
		for sc.Scan() {
			if d, ok := strings.CutPrefix(sc.Text(), "data:"); ok {
				raw = append(raw, strings.TrimSpace(d)...)
				var probe struct{ ID any }
				if json.Unmarshal(raw, &probe) == nil && probe.ID != nil {
					break
				}
				raw = raw[:0]
			}
		}
	} else if raw, err = io.ReadAll(io.LimitReader(resp.Body, maxBody)); err != nil {
		return nil, err
	}
	var out struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("%s: bad answer: %w", u.name, err)
	}
	if out.Error != nil {
		return nil, fmt.Errorf("%s: %s", u.name, out.Error.Message)
	}
	return out.Result, nil
}

func (u *upstream) init(ctx context.Context) error {
	if u.inited {
		return nil
	}
	res, err := u.rpc(ctx, "initialize", map[string]any{
		"protocolVersion": protocols[0],
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "tailnet-relay", "version": version},
	}, 1)
	if err != nil {
		return err
	}
	var info struct {
		Instructions string `json:"instructions"`
	}
	json.Unmarshal(res, &info)
	u.instructions = info.Instructions
	u.rpc(ctx, "notifications/initialized", nil, nil)
	u.inited = true
	return nil
}

// list returns the upstream's tools, asking again at most once a minute.
func (u *upstream) list(ctx context.Context) ([]map[string]any, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.tools != nil && time.Since(u.listed) < time.Minute {
		return u.tools, nil
	}
	if err := u.init(ctx); err != nil {
		return u.tools, err
	}
	res, err := u.rpc(ctx, "tools/list", map[string]any{}, 2)
	if err != nil {
		return u.tools, err
	}
	var out struct {
		Tools []map[string]any `json:"tools"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return u.tools, err
	}
	u.tools, u.listed = out.Tools, time.Now()
	return u.tools, nil
}

func (u *upstream) call(ctx context.Context, tool string, a args) ([]content, error) {
	u.mu.Lock()
	err := u.init(ctx)
	u.mu.Unlock()
	if err != nil {
		return nil, err
	}
	res, err := u.rpc(ctx, "tools/call", map[string]any{"name": tool, "arguments": a}, 3)
	if err != nil {
		return nil, err
	}
	var out struct {
		Content []content `json:"content"`
		IsError bool      `json:"isError"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return nil, err
	}
	if out.IsError {
		var msgs []string
		for _, c := range out.Content {
			if t, ok := c["text"].(string); ok {
				msgs = append(msgs, t)
			}
		}
		return nil, errors.New(strings.Join(msgs, "\n"))
	}
	return out.Content, nil
}

// upstreamTools lists the passed-through tools of every reachable upstream;
// one that does not answer is left out (and logged) rather than failing all.
func upstreamTools(ctx context.Context, ups []*upstream) []tool {
	var tools []tool
	for _, u := range ups {
		lctx, cancel := context.WithTimeout(ctx, 8*time.Second)
		list, err := u.list(lctx)
		cancel()
		if err != nil {
			log.Printf("upstream %s: %v", u.name, err)
		}
		for _, t := range list {
			name, _ := t["name"].(string)
			if name == "" {
				continue
			}
			desc, _ := t["description"].(string)
			schema, _ := t["inputSchema"].(map[string]any)
			if schema == nil {
				schema = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			u, name := u, name
			tools = append(tools, tool{
				name:        u.name + "_" + name,
				description: "[" + u.name + "] " + desc,
				schema:      schema,
				run:         func(ctx context.Context, a args) ([]content, error) { return u.call(ctx, name, a) },
			})
		}
	}
	sort.SliceStable(tools, func(i, j int) bool { return tools[i].name < tools[j].name })
	return tools
}

// upstreamInstructions joins what each upstream says about itself.
func upstreamInstructions(ups []*upstream) string {
	var b strings.Builder
	for _, u := range ups {
		u.mu.Lock()
		if u.instructions != "" {
			fmt.Fprintf(&b, "\n\n## %s (tools prefixed %s_)\n%s", u.name, u.name, u.instructions)
		}
		u.mu.Unlock()
	}
	return b.String()
}
