package continuation

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"
)

// RunOutcome checks a private handoff against the desired result. It never
// queries a destination, starts a job, or grants permission to act.
func RunOutcome(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	const usage = "使い方: dotops outcome-check <完了条件のJSONファイル | ->"
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		fmt.Fprintln(stdout, usage)
		return 0
	}
	if len(args) != 1 || args[0] == "" {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	data, err := readDeclaration(args[0], stdin)
	if err == nil {
		var id, decision string
		id, decision, err = outcomeDecision(data, time.Now())
		if err == nil {
			if decision == "" {
				fmt.Fprintln(stdout, "complete")
				return 0
			}
			fmt.Fprintf(stdout, "%s %s\n", decision, id)
			return 3
		}
	}
	fmt.Fprintln(stderr, err)
	return 1
}

func outcomeDecision(data []byte, now time.Time) (string, string, error) {
	v, err := decode(data)
	if err != nil {
		return "", "", err
	}
	doc, _ := v.(object)
	keys := []string{"schema", "goal_ref", "criteria"}
	repair, hasRepair := doc["repeatable_cause"]
	if hasRepair {
		keys = append(keys, "repeatable_cause")
	}
	if err := requireFields(doc, "$", keys...); err != nil {
		return "", "", err
	}
	if doc["schema"] != json.Number("1") {
		return "", "", fmt.Errorf("$.schema: 整数の 1 が必要")
	}
	if err := recordedText(doc["goal_ref"], "$.goal_ref"); err != nil {
		return "", "", err
	}
	rows, ok := doc["criteria"].([]any)
	if !ok || len(rows) == 0 || len(rows) > 64 {
		return "", "", fmt.Errorf("$.criteria: 1〜64 件の完了条件が必要")
	}
	seen := make(map[string]bool)
	var first, result string
	for i, row := range rows {
		path := fmt.Sprintf("$.criteria[%d]", i)
		m, _ := row.(object)
		id, _ := m["id"].(string)
		if !laneID.MatchString(id) {
			return "", "", fmt.Errorf("%s.id: 有効な識別子が必要", path)
		}
		if seen[id] {
			return "", "", fmt.Errorf("%s.id: 識別子が重複している", path)
		}
		seen[id] = true
		decision, err := outcomeStep(m, path, now)
		if err != nil {
			return "", "", err
		}
		if decision != "" && first == "" {
			first, result = id, decision
		}
	}
	if hasRepair {
		const path = "$.repeatable_cause"
		if err := requireFields(repair, path, "cause_ref", "prevention_id"); err != nil {
			return "", "", err
		}
		cause := repair.(object)
		if err := recordedText(cause["cause_ref"], path+".cause_ref"); err != nil {
			return "", "", err
		}
		id, _ := cause["prevention_id"].(string)
		if !seen[id] {
			return "", "", fmt.Errorf("%s.prevention_id: 再発防止を検証する完了条件が必要", path)
		}
	}
	return first, result, nil
}

func outcomeStep(m object, path string, now time.Time) (string, error) {
	state, _ := m["state"].(string)
	var keys []string
	var decision string
	switch state {
	case "verified":
		keys = []string{"evidence_ref", "observed_at"}
	case "unverified":
		keys = []string{"next_ref"}
		decision = "inspect"
	case "running":
		keys = []string{"evidence_ref", "observed_at", "trigger"}
		decision = "wait"
	case "blocked":
		keys = []string{"reason_ref", "next_ref"}
		decision = "blocked"
	case "not_started":
		keys = []string{"next_ref", "intent", "scope", "permission", "confirmation", "basis_refs"}
		decision = "propose"
	default:
		return "", fmt.Errorf("%s.state: 未定義の状態", path)
	}
	if err := requireFields(m, path, append([]string{"id", "state"}, keys...)...); err != nil {
		return "", err
	}
	for _, k := range []string{"evidence_ref", "reason_ref", "next_ref"} {
		if value, exists := m[k]; exists {
			if err := recordedText(value, path+"."+k); err != nil {
				return "", err
			}
		}
	}
	if when, exists := m["observed_at"]; exists {
		observed, err := timestamp(when, path+".observed_at")
		if err != nil {
			return "", err
		}
		if observed.After(now) {
			return "", fmt.Errorf("%s.observed_at: 確認は未来日時にできない", path)
		}
	}
	if state == "running" {
		if err := checkTrigger(m["trigger"], path+".trigger", now); err != nil {
			return "", err
		}
	}
	if state != "not_started" {
		return decision, nil
	}
	read := func(key string, allowed ...string) (string, error) {
		value, _ := m[key].(string)
		for _, candidate := range allowed {
			if value == candidate {
				return value, nil
			}
		}
		return "", fmt.Errorf("%s.%s: 未定義の値", path, key)
	}
	intent, err := read("intent", "explicit", "strong", "uncertain")
	if err != nil {
		return "", err
	}
	scope, err := read("scope", "same", "expanded")
	if err != nil {
		return "", err
	}
	permission, err := read("permission", "granted", "not_granted")
	if err != nil {
		return "", err
	}
	confirmation, err := read("confirmation", "satisfied", "required")
	if err != nil {
		return "", err
	}
	refs, _ := m["basis_refs"].([]any)
	minimum := 1
	if intent == "strong" {
		minimum = 2
	}
	if len(refs) < minimum || len(refs) > 8 {
		return "", fmt.Errorf("%s.basis_refs: 根拠の件数が不足または過剰", path)
	}
	seen := make(map[string]bool)
	for i, ref := range refs {
		p := fmt.Sprintf("%s.basis_refs[%d]", path, i)
		if err := recordedText(ref, p); err != nil {
			return "", err
		}
		value := strings.TrimSpace(ref.(string))
		if seen[value] {
			return "", fmt.Errorf("%s: 根拠が重複している", p)
		}
		seen[value] = true
	}
	if intent != "uncertain" && scope == "same" && permission == "granted" && confirmation == "satisfied" {
		return "act", nil
	}
	return "propose", nil
}
