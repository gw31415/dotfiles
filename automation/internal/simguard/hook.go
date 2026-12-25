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
	Context  string `json:"additionalContext"`
}

const howto = "simlock lease --platform ios --device \"iPhone 17\" --detach で借り、simlock simctl … で操作し、終わったら simlock release <lease.id> で返す (これらに承認は要らない)。くわしくは simlock instructions。"

// Hook は Claude Code の PreToolUse。迂回のときだけ ask を返し、ほかは何も言わない。
func Hook(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) != 0 {
		fmt.Fprintln(stderr, "usage: dotops simlock-guard < PreToolUse の JSON")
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
	if found == "" {
		return 0
	}
	if err := json.NewEncoder(stdout).Encode(output{specific{
		Event:    "PreToolUse",
		Decision: "ask",
		Reason:   "simlock を通さずにシミュレーターを動かそうとしています: " + found,
		Context:  "このコマンドは simlock の順番待ちを迂回する (" + found + ")。" + howto,
	}}); err != nil {
		return 1
	}
	return 0
}
