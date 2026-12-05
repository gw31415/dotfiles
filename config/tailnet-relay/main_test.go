package main

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

func TestEntranceNeedsToken(t *testing.T) {
	s := &server{name: "t", token: strings.Repeat("x", 32), tools: (&relay{}).tools()}
	body := `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`
	for _, c := range []struct {
		auth string
		want int
	}{{"", 401}, {"Bearer nope", 401}, {"Bearer " + s.token, 200}} {
		req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
		if c.auth != "" {
			req.Header.Set("Authorization", c.auth)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		if w.Code != c.want {
			t.Errorf("auth %q: got %d, want %d", c.auth, w.Code, c.want)
		}
		if c.want == 200 && !strings.Contains(w.Body.String(), `"ssh_exec"`) {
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
