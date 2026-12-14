package continuation

import (
	"bytes"
	"strings"
	"testing"
)

func TestStrictDeclaration(t *testing.T) {
	const good = `{"schema":1,"lanes":[{"id":"x","state":"done","outcome":"完了","outcome_ref":"private-fixture-only"}]}`
	cases := []struct {
		name, data, detail string
		code               int
	}{
		{"valid", good, "1 件", 0},
		{"single genuine replacement-character glyph", strings.Replace(good, "完了", "�", 1), "1 件", 0},
		{"isolated surrogate is not visible", strings.Replace(good, "完了", `\ud800`, 1), "表示できる文字", 1},
		{"surrogate pair is visible", strings.Replace(good, "完了", `\ud800\udc00`, 1), "1 件", 0},
		{"escaped duplicate key", strings.Replace(good, `"id":"x"`, `"id":"x","\u0069d":"x"`, 1), "キーが重複", 1},
		{"float schema", strings.Replace(good, `"schema":1`, `"schema":1.0`, 1), "整数の 1", 1},
		{"overlong", strings.Repeat(" ", maxBytes) + good, "256 KiB", 1},
		{"non-finite numeric value", strings.Replace(good, `"schema":1`, `"schema":-Infinity`, 1), "非有限", 1},
		{"second declaration", good + good, "読み取れない", 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var out, err bytes.Buffer
			code := Run([]string{"-"}, strings.NewReader(tc.data), &out, &err)
			log := out.String() + err.String()
			if code != tc.code || !strings.Contains(log, tc.detail) || strings.Contains(log, "private-fixture-only") ||
				(code == 0 && err.Len() != 0) || (code != 0 && out.Len() != 0) {
				t.Fatalf("code=%d stdout=%q stderr=%q", code, &out, &err)
			}
		})
	}
}
