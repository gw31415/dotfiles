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
		if allowed && !strings.Contains(w.Body.String(), `"http_request"`) {
			t.Errorf("tools/list lacks http_request: %s", w.Body)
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
