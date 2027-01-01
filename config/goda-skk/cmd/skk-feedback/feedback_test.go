package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	p "github.com/gw31415/neoskkd/protocol"
)

func fixture(t *testing.T) (*feedback, p.Request, p.Response) {
	f := openFeedback(filepath.Join(t.TempDir(), "feedback.json"))
	q := p.Request{ID: 1, Client: "amacskk", Op: p.OpLookup, Type: p.TypeNasi, Word: "せいど", Before: "翻訳の", After: "後方の文字"}
	r := p.Response{ID: 1, Sure: true, Candidates: []p.Candidate{
		{Text: "精度", Kind: p.KindWord, Score: new(1.0)},
		{Text: "制度", Kind: p.KindWord, Score: new(0.0)},
		{Text: "聖堂", Kind: p.KindWord},
	}}
	return f, q, r
}

func TestFeedback(t *testing.T) {
	f, q, r := fixture(t)
	now := time.Now()
	ask := func() int { return f.observe(1, q, r, now) }
	choose := func(i int) {
		c := q
		c.Op = p.OpLearn
		c.Candidate = &r.Candidates[i]
		f.observe(1, c, p.Response{ID: q.ID}, now)
	}
	ask()
	choose(0)
	if _, err := os.Stat(f.path); !os.IsNotExist(err) {
		t.Fatal("通常確定を記録した")
	}
	ask()
	choose(1)
	if ask() != 0 {
		t.Fatal("1回で昇格した")
	}
	choose(0)
	ask()
	choose(1)
	if ask() != 0 {
		t.Fatal("連続でない")
	}
	choose(1)
	f = openFeedback(f.path)
	q.After = "別の後文"
	if ask() != 1 {
		t.Fatal("再起動後の補正")
	}
	data, _ := os.ReadFile(f.path)
	if strings.Contains(string(data), "翻訳") || strings.Contains(string(data), "後方") {
		t.Fatal("文脈を保存した")
	}
	for _, before := range []string{"教育の", "翻訳の\n", "翻訳の。", "の", ""} {
		q.Before = before
		if ask() != 0 {
			t.Fatalf("別の文脈に適用 %s", before)
		}
	}
	q.Before = "翻訳の"
	q.NoUser = true
	if ask() != 0 || len(f.pending) != 0 {
		t.Fatal("私用モード")
	}
	q.NoUser = false
	f.control("feedback.pause")
	if ask() != 0 {
		t.Fatal("停止中")
	}
	f.control("feedback.resume")
	if ask() != 1 {
		t.Fatal("再開後")
	}
	choose(0)
	if ask() != 0 {
		t.Fatal("修正を取り消せない")
	}
	f.control("feedback.clear")
	if len(openFeedback(f.path).Cases) != 0 || len(f.pending) != 0 {
		t.Fatal("消去失敗")
	}
}

func TestGoda(t *testing.T) {
	f, q, r := fixture(t)
	q.Client = "goda"
	q.Type = "ari"
	q.Word = "かk"
	q.Okuri = "く"
	now := time.Now()
	op := operation{Kind: "confirm", Ari: true, Block: "く", Midashi: q.Word, Word: "制度", Dev: "自分", T: now.Add(20 * time.Millisecond).UnixNano()}
	f.observe(1, q, r, now)
	f.goda(op, "他端末")
	if len(f.Cases) != 0 {
		t.Fatal("他端末の同期を含めた")
	}
	f.observe(1, p.Request{Op: p.OpComplete}, p.Response{}, now)
	f.goda(op, "自分")
	f.goda(op, "自分")
	if len(f.Cases) != 1 || f.Cases[0].Support != 1 {
		t.Fatal("通知の遅れか二重計上")
	}
	f.observe(1, q, r, now)
	f.observe(2, q, r, now)
	f.goda(op, "自分")
	if f.Cases[0].Support != 1 {
		t.Fatal("複数接続の誤帰属")
	}
	f.observe(2, q, r, now)
	op.T = now.Add(window + time.Second).UnixNano()
	f.goda(op, "自分")
	if f.Cases[0].Support != 1 {
		t.Fatal("有効期限切れ")
	}
}

func TestPurgeAndExpiry(t *testing.T) {
	f, q, r := fixture(t)
	now := time.Now()
	for i, b := range []string{"翻訳の", "教会の"} {
		q.Before = b
		f.observe(1, q, r, now)
		c := q
		c.Op = p.OpLearn
		c.Candidate = &r.Candidates[i+1]
		f.observe(1, c, p.Response{ID: q.ID}, now)
	}
	q.Op = p.OpPurge
	q.Candidate = &r.Candidates[1]
	f.observe(1, q, p.Response{ID: q.ID}, now)
	if len(f.Cases) != 1 || f.Cases[0].Chosen != "聖堂" {
		t.Fatal("無関係な候補を削除した")
	}
	f.expire(now.Add(lifetime + time.Minute))
	if len(openFeedback(f.path).Cases) != 0 {
		t.Fatal("期限切れを保存した")
	}
}
func TestProtocol(t *testing.T) {
	data := []byte(`{"id":4,"sure":true,"extra":42,"candidates":[{"text":"甲"},{"text":"乙","note":1}]}`)
	var r struct {
		ID, Extra  int
		Sure       bool
		Candidates []struct {
			Text string
			Note int
		}
	}
	if json.Unmarshal(promote(data, 1), &r) != nil || r.ID != 4 || r.Extra != 42 || r.Sure || r.Candidates[0].Note != 1 || r.Candidates[1].Text != "甲" {
		t.Fatal("応答の互換性")
	}
}
