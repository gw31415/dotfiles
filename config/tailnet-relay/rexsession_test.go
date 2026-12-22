package main

import (
	"strings"
	"testing"
)

func TestCheckNewSession(t *testing.T) {
	for _, s := range []string{"new", "new --json", "new work", "new --cwd dir work", "--color never new rei-blog-work", "new -- echo hi", "new rei-123-task"} {
		if checkNewSession(strings.Fields(s)) == nil {
			t.Error(s)
		}
	}
	for _, s := range []string{"new --help", "new --json rei-1a2b-build", "new claude-abcd-build", "new rex-exec-0123456789abcdef", "window new work", "capture -s new", "--timeout 2s new --window work rei-1234-ok"} {
		if err := checkNewSession(strings.Fields(s)); err != nil {
			t.Error(s, err)
		}
	}
}
