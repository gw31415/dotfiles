package continuation

import (
	"bytes"
	"strings"
	"testing"
)

func TestOutcomeGate(t *testing.T) {
	const verified = `{"id":"change","state":"verified","evidence_ref":"private-evidence","observed_at":"2025-01-01T00:00:00Z"}`
	const pending = `{"id":"delivery","state":"not_started","next_ref":"private-action","intent":"strong","scope":"same","permission":"granted","confirmation":"satisfied","basis_refs":["goal-message","existing-approval"]}`
	const waiting = `{"id":"available","state":"running","evidence_ref":"private-run","observed_at":"2025-01-01T00:00:00Z","trigger":{"kind":"event","event":"publish-finished","receipt":"private-receipt","check_by":"2099-01-01T14:00:00Z"}}`
	cases := []struct {
		name, criteria, want string
		code                 int
	}{
		{"observed outcome closes work", verified, "complete", 0},
		{"push does not prove the intended delivery", verified + "," + pending, "act delivery", 3},
		{"uncertain intent proposes", strings.Replace(pending, `"strong"`, `"uncertain"`, 1), "propose delivery", 3},
		{"expanded destination proposes", strings.Replace(pending, `"same"`, `"expanded"`, 1), "propose delivery", 3},
		{"permission missing proposes", strings.Replace(pending, `"granted"`, `"not_granted"`, 1), "propose delivery", 3},
		{"required confirmation proposes", strings.Replace(pending, `"satisfied"`, `"required"`, 1), "propose delivery", 3},
		{"known active work is not restarted", waiting + "," + pending, "wait available", 3},
		{"unknown upstream state read first", `{"id":"notify","state":"unverified","next_ref":"lookup"}` + "," + pending, "inspect notify", 3},
		{"blocker is not authorization", `{"id":"notify","state":"blocked","reason_ref":"auth","next_ref":"owner-sign-in"}`, "blocked notify", 3},
		{"a single observation is not strong evidence", strings.Replace(pending, `,"existing-approval"`, "", 1), "根拠の件数", 1},
		{"duplicate evidence is not corroboration", strings.Replace(pending, "existing-approval", "goal-message", 1), "根拠が重複", 1},
		{"a verified item requires evidence", strings.Replace(verified, `,"evidence_ref":"private-evidence"`, "", 1), "必須項目", 1},
		{"future observations do not count", strings.Replace(verified, "2025-", "2099-", 1), "未来日時", 1},
		{"invalid suffix cannot be masked by earlier waiting", waiting + "," + `{"id":"typo","state":"bad"}`, "未定義の状態", 1},
		{"duplicate criteria fail closed", verified + "," + verified, "識別子が重複", 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			record := `{"schema":1,"goal_ref":"private-goal","criteria":[` + tc.criteria + "]}"
			var out, errors bytes.Buffer
			got := RunOutcome([]string{"-"}, strings.NewReader(record), &out, &errors)
			display := out.String() + errors.String()
			if got != tc.code || !strings.Contains(display, tc.want) || strings.Contains(display, "private-") {
				t.Fatalf("status=%d stdout=%q stderr=%q", got, &out, &errors)
			}
		})
	}
}

func TestOutcomeRepeatableCauseRequiresVerification(t *testing.T) {
	const checked = `{"id":"unblocked","state":"verified","evidence_ref":"issue-fixed","observed_at":"2025-01-01T00:00:00Z"}`
	const improvement = `{"id":"prevent","state":"not_started","next_ref":"repair-existing-rule","intent":"strong","scope":"same","permission":"granted","confirmation":"satisfied","basis_refs":["recurrence","maintainer-scope"]}`
	for _, tc := range []struct {
		records, want string
		code          int
	}{
		{checked, "再発防止を検証する完了条件が必要", 1},
		{checked + "," + improvement, "act prevent", 3},
		{checked + "," + strings.Replace(improvement, `"granted"`, `"not_granted"`, 1), "propose prevent", 3},
		{checked + "," + strings.Replace(checked, "unblocked", "prevent", 1), "complete", 0},
	} {
		input := `{"schema":1,"goal_ref":"goal","repeatable_cause":{"cause_ref":"repeatable-cause","prevention_id":"prevent"},"criteria":[` + tc.records + "]}"
		var out, err bytes.Buffer
		got := RunOutcome([]string{"-"}, strings.NewReader(input), &out, &err)
		if got != tc.code || !strings.Contains(out.String()+err.String(), tc.want) {
			t.Fatalf("code=%d stdout=%q stderr=%q", got, &out, &err)
		}
	}
}
