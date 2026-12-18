package main

import (
	"context"
	"os"
	"strings"
	"testing"
)

func TestOpenUsage(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	run := openUsageTool().run
	if _, err := run(context.Background(), args{"path": "x"}); err == nil {
		t.Fatal("unexpected argument")
	}
	d := home + "/.local/state/openusage"
	if err := os.MkdirAll(d, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(d+"/snapshot.json", []byte(`{"asOf":"2001-01-01T00:00:00Z","plans":[],"private":"omit"}`), 0600); err != nil {
		t.Fatal(err)
	}
	c, err := run(context.Background(), args{})
	if err != nil || !strings.Contains(c[0]["text"].(string), `"stale":true`) || strings.Contains(c[0]["text"].(string), "omit") {
		t.Fatal(c, err)
	}
}
