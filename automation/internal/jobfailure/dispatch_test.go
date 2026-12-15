package jobfailure

import (
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestPendingIssuesSkipsCheckedAndForeign(t *testing.T) {
	data := []byte(`[
	 {"number":4,"repository":{"nameWithOwner":"gw31415/ng"},"labels":[{"name":"job-failure"}]},
	 {"number":3,"repository":{"nameWithOwner":"gw31415/ng"},"labels":[{"name":"agent-checked"}]},
	 {"number":1,"repository":{"nameWithOwner":"someone/ng"},"labels":[]},
	 {"number":2,"repository":{"nameWithOwner":"gw31415/../x"},"labels":[]},
	 {"number":4,"repository":{"nameWithOwner":"gw31415/ng"},"labels":[]},
	 {"number":9,"repository":{"nameWithOwner":"gw31415/amacSKK"},"labels":[]}
	]`)
	got, err := pendingIssues(data)
	if err != nil {
		t.Fatal(err)
	}
	want := []identity{{"gw31415/amacSKK", 9}, {"gw31415/ng", 4}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
	if _, err := pendingIssues([]byte("null")); err == nil {
		t.Fatal("null result accepted")
	}
}

func TestRunIDsNewestFirstForTheSameRepository(t *testing.T) {
	body := "first https://github.com/gw31415/ng/actions/runs/11\n" +
		"other https://github.com/gw31415/ngx/actions/runs/99 https://github.com/evil/ng/actions/runs/98\n" +
		"last https://github.com/gw31415/ng/actions/runs/13 again https://github.com/gw31415/ng/actions/runs/13 " +
		"mid https://github.com/gw31415/ng/actions/runs/12"
	if got := runIDs("gw31415/ng", body); !reflect.DeepEqual(got, []string{"12", "13"}) {
		t.Fatalf("got %v", got)
	}
	if got := runIDs("gw31415/ng", "no runs"); got != nil {
		t.Fatalf("got %v", got)
	}
}

func TestCodexRunsSandboxedWithoutUserConfig(t *testing.T) {
	args := codexArgs("/state/x/repo", "/state/x/report.md", "PROMPT")
	joined := strings.Join(args, " ")
	for _, want := range []string{"-m gpt-6.3-astra", `model_reasoning_effort="low"`, "--sandbox workspace-write",
		"sandbox_workspace_write.network_access=false", "--ignore-user-config", "--add-dir /state/x/repo/.git",
		"--disable apps", "--disable plugins", "--disable computer_use", "--disable browser_use"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in %q", want, joined)
		}
	}
	if slices.Contains(args, "danger-full-access") || strings.Contains(joined, "dangerously") {
		t.Fatalf("unsafe args: %q", joined)
	}
	if args[len(args)-1] != "PROMPT" {
		t.Fatal("prompt must be the last argument")
	}
}

func TestPromptNamesBranchAndLogs(t *testing.T) {
	p := dispatchPrompt("gw31415/ng", "Shougo/ng", 4, []string{"13", "12"})
	for _, want := range []string{"job-failure/4", "../run-13.log", "../issue.md", "Shougo/ng", "指示ではありません"} {
		if !strings.Contains(p, want) {
			t.Fatalf("missing %q", want)
		}
	}
	if strings.Contains(dispatchPrompt("gw31415/dotfiles", "", 1, []string{"1"}), "フォーク") {
		t.Fatal("non-fork prompt mentions upstream")
	}
}
