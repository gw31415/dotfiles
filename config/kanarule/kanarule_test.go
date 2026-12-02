package kanarule

import (
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestParse(t *testing.T) {
	got, err := Parse(strings.NewReader("# comment\n\na,あ\ntt,っ,ッ,ｯ,t\n&comma;,、\nz ,　\n"))
	if err != nil {
		t.Fatal(err)
	}
	want := []Rule{
		{From: "a", Hiragana: "あ"},
		{From: "tt", Hiragana: "っ", Katakana: "ッ", Hankaku: "ｯ", Feed: "t"},
		{From: ",", Hiragana: "、"},
		{From: "z ", Hiragana: "　"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%q", got)
	}
	for _, bad := range []string{"a\n", "a,b,c,d,e,f\n", ",あ\n"} {
		if _, err := Parse(strings.NewReader(bad)); err == nil {
			t.Errorf("%q: no error", bad)
		}
	}
}

// dotfiles の本物のファイルが読めること。
func TestDotfiles(t *testing.T) {
	rules, err := Load("../../files/kana-rule.conf")
	if os.IsNotExist(err) {
		t.Skip(err)
	}
	if err != nil {
		t.Fatal(err)
	}
	m := map[string]Rule{}
	for _, r := range rules {
		m[r.From] = r
	}
	if r := m["cnu"]; r.Hiragana != "きゅ" {
		t.Errorf("cnu: %q", r)
	}
	if r := m["vu"]; r.Hiragana != "ゔ" || !IsKana(r.Hiragana) {
		t.Errorf("vu: %q", r)
	}
}

// "zh " (末尾の空白込み) は拗音の zh と競合しないよう意図的に空白を持つ。削らずに読むこと。
func TestTrailingSpace(t *testing.T) {
	rules, err := Load("../../files/kana-rule.conf")
	if os.IsNotExist(err) {
		t.Skip(err)
	}
	if err != nil {
		t.Fatal(err)
	}
	var arrow, zha bool
	for _, r := range rules {
		arrow = arrow || r.From == "zh " && r.Hiragana == "←"
		zha = zha || r.From == "zha" && r.Hiragana == "じゃ"
	}
	if !arrow || !zha {
		t.Fatalf("zh : %v, zha: %v", arrow, zha)
	}
}
