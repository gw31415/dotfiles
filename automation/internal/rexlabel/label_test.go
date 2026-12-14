package rexlabel

import "testing"

func TestManaged(t *testing.T) {
	for _, label := range []string{"claude-done", "rei-1a2b-index-build", "rex-exec-0123456789abcdef"} {
		if !Managed(label) {
			t.Error("認識漏れ", label)
		}
	}
	for _, label := range []string{"rei-blog-review", "rei-blog", "rei-user", "rei-blog-", "rei-123-task", "rei-1234-Task", "rex-exec-test", "mcp-personal", "user-session"} {
		if Managed(label) {
			t.Error("対象外", label)
		}
	}
}
