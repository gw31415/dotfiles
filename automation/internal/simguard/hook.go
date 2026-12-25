package simguard

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

type output struct {
	Specific specific `json:"hookSpecificOutput"`
}
type specific struct {
	Event    string `json:"hookEventName"`
	Decision string `json:"permissionDecision"`
	Reason   string `json:"permissionDecisionReason"`
	Context  string `json:"additionalContext,omitempty"`
}

const howto = "simlock lease --platform ios --device \"iPhone 17\" --detach で借り、simlock simctl … で操作し、終わったら simlock release <lease.id> で返す (これらに承認は要らない)。くわしくは simlock instructions。"

// Codex の hook は ask を返せない (0.180 で未対応)。止めて、承認を求める規則 (config/codex/simlock.rules) が
// ある書き方で出し直させる。
const bypass = "env SIMLOCK_BYPASS=1 "

// asksInCodex は、その規則が確実に当たる 1 つだけのコマンドか。Codex は置換やリダイレクトを含む文を分けずに
// 1 つの bash として見るので、規則が当たらない。そういう書き方は通さない。
func asksInCodex(command string) bool {
	return strings.HasPrefix(command, bypass) && !strings.ContainsAny(command, "$`<>|&;(){}*?\\\n")
}

// Hook は PreToolUse。迂回のときだけ、Claude Code には ask、Codex (--codex) には deny を返す。ほかは何も言わない。
func Hook(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	codex := len(args) == 1 && args[0] == "--codex"
	if len(args) != 0 && !codex {
		fmt.Fprintln(stderr, "usage: dotops simlock-guard [--codex] < PreToolUse の JSON")
		return 2
	}
	var in struct {
		Tool  string `json:"tool_name"`
		Cwd   string `json:"cwd"`
		Input struct {
			Command string `json:"command"`
		} `json:"tool_input"`
	}
	if err := json.NewDecoder(stdin).Decode(&in); err != nil {
		fmt.Fprintln(stderr, "dotops simlock-guard: 入力を読めない:", err)
		return 1
	}
	found := ""
	if strings.Contains(in.Tool, "__DeviceInteraction") {
		// Xcode の MCP の画面操作。Xcode がシミュレーターを直接起こす。
		found = "Xcode の " + in.Tool[strings.LastIndex(in.Tool, "__")+2:]
	} else {
		found = Check(in.Input.Command, in.Cwd)
	}
	if found == "" || codex && asksInCodex(in.Input.Command) {
		return 0
	}
	out := specific{
		Event:    "PreToolUse",
		Decision: "ask",
		Reason:   "simlock を通さずにシミュレーターを動かそうとしています: " + found,
		Context:  "このコマンドは simlock の順番待ちを迂回する (" + found + ")。" + howto,
	}
	if codex {
		out.Decision, out.Context = "deny", ""
		out.Reason = "simlock の順番待ちを迂回するので止めた (" + found + ")。" + howto +
			" どうしても直接動かすときは、変数・パイプ・リダイレクトを使わない 1 つのコマンドにして頭に `" + bypass + "` を付けると、ユーザーに承認を求める。"
	}
	if err := json.NewEncoder(stdout).Encode(output{out}); err != nil {
		return 1
	}
	return 0
}
