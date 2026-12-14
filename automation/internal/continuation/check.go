package continuation

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

const maxBytes = 256 * 1024

var laneID = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`)
var dateTime = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$`)
var fields = map[string][]string{
	"running":   {"owner", "checkpoint", "next", "run_ref", "observed_at", "trigger"},
	"waiting":   {"owner", "checkpoint", "next", "trigger"},
	"blocked":   {"owner", "checkpoint", "next", "reason", "resume_when", "report_ref"},
	"done":      {"outcome", "outcome_ref"},
	"cancelled": {"outcome", "outcome_ref"},
}

var errRead = errors.New("UTF-8 JSON の宣言を読み取れない")
var errDuplicate = errors.New("JSON のキーが重複している")
var errConstant = errors.New("JSON に非有限の数値がある")

func Run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	const usage = "使い方: dotops continuation-check [--previous <前回受理したJSONファイル>] <今回のJSONファイル | ->"
	var previous []lane
	var path string
	switch {
	case len(args) == 1 && (args[0] == "-h" || args[0] == "--help"):
		fmt.Fprintln(stdout, usage)
		return 0
	case len(args) == 1 && args[0] != "--previous":
		path = args[0]
	case len(args) == 3 && args[0] == "--previous" && args[1] != "-":
		previous = checkedLanes(args[1], stdin, stderr, time.Time{}, "前回 ")
		if previous == nil {
			return 1
		}
		path = args[2]
	default:
		fmt.Fprintln(stderr, usage)
		return 2
	}
	current := checkedLanes(path, stdin, stderr, time.Now(), "")
	if current == nil || !checkCoverage(previous, current, stderr) {
		return 1
	}
	fmt.Fprintf(stdout, "%d 件の継続宣言を検査した（実行先は未照合）\n", len(current))
	return 0
}

type lane struct{ id, state string }
type object map[string]any

func readDeclaration(path string, in io.Reader) ([]byte, error) {
	if path != "-" {
		f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err != nil {
			return nil, errRead
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return nil, errRead
		}
		if !info.Mode().IsRegular() {
			return nil, errors.New("宣言には通常ファイルまたは標準入力を指定する")
		}
		in = f
	}
	b, err := io.ReadAll(io.LimitReader(in, maxBytes+1))
	if err != nil {
		return nil, errRead
	}
	if len(b) > maxBytes {
		return nil, errors.New("宣言が 256 KiB を超えている")
	}
	if !utf8.Valid(b) {
		return nil, errRead
	}
	return b, nil
}

func decode(b []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	v, err := value(d, b, 0)
	switch {
	case errors.Is(err, errDuplicate), errors.Is(err, errConstant):
		return nil, err
	case err != nil:
		return nil, errRead
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, errRead
	}
	return v, nil
}

func value(d *json.Decoder, b []byte, depth int) (any, error) {
	if depth >= 990 {
		return nil, errRead
	}
	offset := d.InputOffset()
	token, err := d.Token()
	if err != nil {
		rest := bytes.TrimLeft(b[offset:], " \t\r\n:,")
		for _, word := range []string{"NaN", "Infinity", "-Infinity"} {
			if bytes.HasPrefix(rest, []byte(word)) {
				return nil, errConstant
			}
		}
		return nil, err
	}
	switch token {
	case json.Delim('{'):
		m := object{}
		duplicate := false
		for d.More() {
			keyStart := d.InputOffset()
			key, err := d.Token()
			if err != nil {
				return nil, err
			}
			k, ok := key.(string)
			if !ok {
				return nil, errRead
			}
			k = preserveSurrogates(k, b[keyStart:d.InputOffset()])
			v, err := value(d, b, depth+1)
			if err != nil {
				return nil, err
			}
			if _, exists := m[k]; exists {
				duplicate = true
			}
			m[k] = v
		}
		if _, err := d.Token(); err != nil {
			return nil, err
		}
		if duplicate {
			return nil, errDuplicate
		}
		return m, nil
	case json.Delim('['):
		var a []any
		for d.More() {
			v, err := value(d, b, depth+1)
			if err != nil {
				return nil, err
			}
			a = append(a, v)
		}
		_, err := d.Token()
		return a, err
	default:
		if s, ok := token.(string); ok {
			return preserveSurrogates(s, b[offset:d.InputOffset()]), nil
		}
		return token, nil
	}
}

// The legacy reader preserves unpaired surrogate escapes as non-printing code
// points, whereas encoding/json converts them to a visible U+FFFD. Preserve
// their identity in keys and ensure they cannot satisfy the visible-text check.
func preserveSurrogates(decoded string, raw []byte) string {
	if !strings.ContainsRune(decoded, utf8.RuneError) {
		return decoded
	}
	raw = bytes.TrimLeft(raw, " \t\r\n:,")
	raw = raw[1 : len(raw)-1]
	var result strings.Builder
	start := 0
	appendPart := func(end int) {
		var part string
		_ = json.Unmarshal([]byte("\""+string(raw[start:end])+"\""), &part)
		result.WriteString(part)
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		if raw[i+1] != 'u' {
			i++
			continue
		}
		point, _ := strconv.ParseUint(string(raw[i+2:i+6]), 16, 16)
		if point >= 0xd800 && point <= 0xdbff && len(raw)-i >= 12 &&
			raw[i+6] == '\\' && raw[i+7] == 'u' {
			next, _ := strconv.ParseUint(string(raw[i+8:i+12]), 16, 16)
			if next >= 0xdc00 && next <= 0xdfff {
				i += 11
				continue
			}
		}
		if point >= 0xd800 && point <= 0xdfff {
			appendPart(i)
			// Invalid UTF-8 cannot occur in the source input, so this marker
			// cannot collide with a literal or well-formed escaped character.
			result.WriteByte(byte(0xe0 | point>>12))
			result.WriteByte(byte(0x80 | point>>6&0x3f))
			result.WriteByte(byte(0x80 | point&0x3f))
			start = i + 6
		}
		i += 5
	}
	if start == 0 {
		return decoded
	}
	appendPart(len(raw))
	return result.String()
}

func requireFields(v any, path string, keys ...string) error {
	m, ok := v.(object)
	if !ok {
		return fmt.Errorf("%s: オブジェクトが必要", path)
	}
	var missing []string
	for _, key := range keys {
		if _, ok := m[key]; !ok {
			missing = append(missing, key)
		}
	}
	if len(missing) != 0 {
		return fmt.Errorf("%s: 必須項目がない (%s)", path, strings.Join(missing, ", "))
	}
	if len(m) != len(keys) {
		return fmt.Errorf("%s: 未定義の項目がある", path)
	}
	return nil
}

func checkedLanes(path string, stdin io.Reader, stderr io.Writer, now time.Time, label string) []lane {
	data, err := readDeclaration(path, stdin)
	var list []any
	if err == nil {
		list, err = declaration(data)
	}
	if err != nil {
		fmt.Fprintln(stderr, label+err.Error())
		return nil
	}

	seen := map[string]bool{}
	var result []lane
	valid := true
	for i, v := range list {
		item, err := checkLane(v, fmt.Sprintf("$.lanes[%d]", i), now, seen)
		if err != nil {
			fmt.Fprintln(stderr, label+err.Error())
			valid = false
		} else {
			result = append(result, item)
		}
	}
	if !valid {
		return nil
	}
	return result
}

func declaration(data []byte) ([]any, error) {
	v, err := decode(data)
	if err != nil {
		return nil, err
	}
	if err := requireFields(v, "$", "schema", "lanes"); err != nil {
		return nil, err
	}
	record := v.(object)
	if record["schema"] != json.Number("1") {
		return nil, errors.New("$.schema: 整数の 1 が必要")
	}
	list, ok := record["lanes"].([]any)
	if !ok || len(list) < 1 || len(list) > 256 {
		return nil, errors.New("$.lanes: 1〜256 件の記録が必要")
	}
	return list, nil
}

func checkLane(v any, path string, now time.Time, seen map[string]bool) (lane, error) {
	m, _ := v.(object)
	state, _ := m["state"].(string)
	f, ok := fields[state]
	if !ok {
		return lane{}, fmt.Errorf("%s.state: 未定義の状態", path)
	}
	if err := requireFields(m, path, append([]string{"id", "state"}, f...)...); err != nil {
		return lane{}, err
	}
	id, _ := m["id"].(string)
	if !laneID.MatchString(id) {
		return lane{}, fmt.Errorf("%s.id: 英小文字から始まる識別子が必要", path)
	}
	if seen[id] {
		return lane{}, fmt.Errorf("%s.id: 識別子が重複している", path)
	}
	seen[id] = true
	for _, key := range f {
		p := path + "." + key
		switch key {
		case "trigger":
			if err := checkTrigger(m[key], p, now); err != nil {
				return lane{}, err
			}
		case "observed_at":
			ts, err := timestamp(m[key], p)
			if err != nil {
				return lane{}, err
			}
			if !now.IsZero() && ts.After(now) {
				return lane{}, fmt.Errorf("%s: 実行確認は未来日時にできない", p)
			}
		default:
			if err := recordedText(m[key], p); err != nil {
				return lane{}, err
			}
		}
	}
	return lane{id, state}, nil
}

func recordedText(v any, path string) error {
	s, _ := v.(string)
	for len(s) > 0 {
		r, n := utf8.DecodeRuneInString(s)
		s = s[n:]
		if (r != utf8.RuneError || n > 1) && !strings.ContainsRune("\u115f\u1160\u2800\u3164\uffa0", r) && unicode.IsOneOf([]*unicode.RangeTable{unicode.L, unicode.N, unicode.P, unicode.S}, r) {
			return nil
		}
	}
	return fmt.Errorf("%s: 表示できる文字・数字・記号を含める", path)
}

func timestamp(v any, path string) (time.Time, error) {
	s, _ := v.(string)
	if dateTime.MatchString(s) && s[:4] != "0000" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err == nil && t.UTC().Year() >= 1 && t.UTC().Year() <= 9999 {
			return t, nil
		}
	}
	return time.Time{}, fmt.Errorf("%s: 時差付きの日時が必要", path)
}

func checkTrigger(v any, path string, now time.Time) error {
	m, _ := v.(object)
	kind, _ := m["kind"].(string)
	keys := []string{"kind", "receipt", "check_by"}
	switch kind {
	case "event":
		keys = append(keys, "event")
	case "once":
	default:
		return fmt.Errorf("%s.kind: event または once が必要", path)
	}
	if err := requireFields(m, path, keys...); err != nil {
		return err
	}
	if err := recordedText(m["receipt"], path+".receipt"); err != nil {
		return err
	}
	if kind == "event" {
		if err := recordedText(m["event"], path+".event"); err != nil {
			return err
		}
	}
	check, err := timestamp(m["check_by"], path+".check_by")
	if err != nil {
		return err
	}
	if !now.IsZero() && !check.After(now) {
		return fmt.Errorf("%s.check_by: 期限が過ぎている。実際の結果を照合する", path)
	}
	return nil
}

func checkCoverage(previous, current []lane, stderr io.Writer) bool {
	currentStates := make(map[string]string, len(current))
	for _, item := range current {
		currentStates[item.id] = item.state
	}
	valid := true
	for i, item := range previous {
		state, ok := currentStates[item.id]
		switch {
		case !ok:
			fmt.Fprintf(stderr, "前回 $.lanes[%d]: 今回の宣言に引き継がれていない\n", i)
		case (item.state == "done" || item.state == "cancelled") && state != "done" && state != "cancelled":
			fmt.Fprintf(stderr, "前回 $.lanes[%d]: 終端の記録を残し、別作業は新しい識別子で登録する\n", i)
		default:
			continue
		}
		valid = false
	}
	return valid
}
