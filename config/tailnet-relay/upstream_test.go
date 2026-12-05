package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestUpstreamPassThrough(t *testing.T) {
	inner := &server{name: "inner", tools: []tool{{
		name: "echo", description: "echo back", schema: schema(nil, map[string]any{}),
		run: func(_ context.Context, a args) ([]content, error) { return text("got " + a.str("x")), nil },
	}}, authorize: func(*http.Request) (string, bool) { return "t", true }}
	ts := httptest.NewServer(inner)
	defer ts.Close()
	ups, err := parseUpstreams("pi="+ts.URL+"/mcp", ts.Client())
	if err != nil {
		t.Fatal(err)
	}
	outer := &server{name: "relay", ups: ups, authorize: func(*http.Request) (string, bool) { return "t", true }}
	tools := outer.allTools(context.Background())
	if len(tools) != 1 || tools[0].name != "pi_echo" || !strings.HasPrefix(tools[0].description, "[pi]") {
		t.Fatalf("tools: %+v", tools)
	}
	c, err := tools[0].run(context.Background(), args{"x": "y"})
	if err != nil || c[0]["text"] != "got y" {
		t.Fatalf("call: %v %v", c, err)
	}
}
