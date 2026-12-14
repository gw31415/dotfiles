package main

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

func TestEntranceAsksTailscale(t *testing.T) {
	s := &server{name: "t", tools: (&relay{}).tools()}
	body := `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`
	for _, allowed := range []bool{false, true} {
		s.authorize = func(*http.Request) (string, bool) { return "tunnel", allowed }
		w := httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body)))
		want := map[bool]int{false: 403, true: 200}[allowed]
		if w.Code != want {
			t.Errorf("allowed %v: got %d, want %d", allowed, w.Code, want)
		}
		if allowed && !strings.Contains(w.Body.String(), `"ssh_exec"`) {
			t.Errorf("tools/list lacks ssh_exec: %s", w.Body)
		}
	}
}

func TestReverseName(t *testing.T) {
	if got := reverseName(netip.MustParseAddr("100.64.1.2")); got != "2.1.64.100.in-addr.arpa." {
		t.Error(got)
	}
	if got := reverseName(netip.MustParseAddr("fd7a:115c:a1e0::1")); !strings.HasPrefix(got, "1.0.0.0.") || !strings.HasSuffix(got, "e.1.a.c.5.1.1.a.7.d.f.ip6.arpa.") {
		t.Error(got)
	}
}

func TestIsText(t *testing.T) {
	if !isText("application/json; charset=utf-8", nil) || isText("image/png", []byte("abc")) || !isText("", []byte("hello")) || isText("", []byte{0, 1}) {
		t.Error("isText")
	}
}

func TestRexExecHelpers(t *testing.T) {
	if got, ok := exitResult("out\nmore\n\n__relay_exit_ab:3\n", "__relay_exit_ab"); !ok || got != "out\nmore\n[exit 3]" {
		t.Errorf("exitResult: %q %v", got, ok)
	}
	if _, ok := exitResult("still going\n", "__relay_exit_ab"); ok {
		t.Error("exitResult found a marker that is not there")
	}
	if got := reapLog("../pi apply/x"); got != "/tmp/rex_exec-_pi_apply_x.log" {
		t.Error(got)
	}
}

func TestParseCreated(t *testing.T) {
	s := parseCreated("oci", "claude-1a2b-x", "", `{"session_id":"session:1","initial_windows":[{"window_id":"window:1","block_ids":["block:1"]}]}`)
	if s.session != "session:1" || s.block != "block:1" || s.window != "" || s.remove()[0] != "kill" {
		t.Errorf("new session: %+v", s)
	}
	w := parseCreated("oci", "tests", "claude-1a2b-x", `{"window_id":"window:2","block_ids":["block:2"]}`)
	if w.session != "claude-1a2b-x" || w.window != "window:2" || w.block != "block:2" || strings.Join(w.remove(), " ") != "window close -s claude-1a2b-x window:2" {
		t.Errorf("tab: %+v", w)
	}
}

func TestCloseOnlyCreatedTerminal(t *testing.T) {
	s := execTerm{session: "session:a", block: "block:1"}
	const one = `{"block_id":"block:1","window_id":"window:w"}`
	const same = `{"block_id":"block:2","window_id":"window:w"}`
	const other = `{"block_id":"block:3","window_id":"window:x"}`
	for _, tc := range []struct{ window, blocks, want string }{
		{"", one, "kill session:a"},
		{"", one + "," + other, "block close -s session:a block:1"},
		{"window:w", one + "," + other, "window close -s session:a window:w"},
		{"window:w", one + "," + same, "block close -s session:a block:1"},
		{"window:x", one + "," + other, ""},
		{"", other, ""},
		{"", one + ",{}", ""},
	} {
		s.window = tc.window
		if got := strings.Join(s.closeArgs(`{"blocks":[`+tc.blocks+`]}`), " "); got != tc.want {
			t.Errorf("%+v: %q", tc, got)
		}
	}
}
