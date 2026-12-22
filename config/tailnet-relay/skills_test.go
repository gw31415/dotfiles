package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestSkillRPCEntry(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	dir := filepath.Join(home, ".config/mise/oci/mcp-usage")
	node := filepath.Join(home, ".local/share/mise/shims/node")
	for _, path := range []string{dir, filepath.Dir(node)} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	const shim = `#!/bin/sh
[ "$PWD" = "$HOME/.config/mise/oci/mcp-usage" ] && [ "$1" = rpc.mjs ] && [ "$2" = skills_read ] || exit 1
cat
`
	if err := os.WriteFile(node, []byte(shim), 0700); err != nil {
		t.Fatal(err)
	}
	input := json.RawMessage(`{"uri":"skill://example/SKILL.md"}`)
	out, err := skillRPC(context.Background(), "skills_read", input)
	if err != nil || string(out) != string(input) {
		t.Fatalf("skillRPC returned %q, %v", out, err)
	}
}
