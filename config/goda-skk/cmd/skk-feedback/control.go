package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"path/filepath"
	"slices"
	"time"

	p "github.com/gw31415/neoskkd/protocol"
)

type report struct {
	Paused, Examples, Broken bool
	Count, Active, Misses    int
	Cases                    []record `json:",omitempty"`
	Error                    string   `json:",omitempty"`
}

func (f *feedback) control(op string) report {
	f.Lock()
	defer f.Unlock()
	var update bool
	if f.broken && op != "feedback.clear" && op != "feedback.status" {
		return report{Error: "履歴が読み書きできません"}
	}
	switch op {
	case "feedback.status", "feedback.list", "feedback.replay":
	case "feedback.clear":
		paused, examples := f.Paused, f.Examples
		f.state = fresh()
		f.Paused, f.Examples = paused, examples
		f.broken = false
		update = true
	case "feedback.pause", "feedback.resume":
		f.Paused = op == "feedback.pause"
		update = true
	case "feedback.examples-on", "feedback.examples-off":
		f.Examples = op == "feedback.examples-on"
		if !f.Examples {
			for i := range f.Cases {
				f.Cases[i].Left = ""
			}
		}
		update = true
	default:
		return report{Error: "status / list / replay / pause / resume / clear / examples-on / examples-off"}
	}
	if update {
		clear(f.pending)
		clear(f.recent)
		f.commit()
		if f.broken {
			return report{Error: "履歴を保存できません"}
		}
	}
	out := report{Paused: f.Paused, Examples: f.Examples, Broken: f.broken, Count: len(f.Cases)}
	for _, v := range f.Cases {
		out.Misses += v.Misses
		if v.Support >= 2 {
			out.Active++
		}
	}
	if op == "feedback.list" || op == "feedback.replay" {
		out.Cases = slices.Clone(f.Cases)
	}
	return out
}

func command(dir, action string, w io.Writer) error {
	c, err := net.DialTimeout("unix", filepath.Join(dir, "neoskkd.sock"), time.Second)
	if err != nil {
		return err
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	if err = json.NewEncoder(c).Encode(p.Request{Op: "feedback." + action}); err != nil {
		return err
	}
	var r report
	if err = json.NewDecoder(c).Decode(&r); err != nil {
		return err
	}
	if r.Error != "" {
		return errors.New(r.Error)
	}
	if r.Broken {
		return errors.New("履歴の読み書きに失敗、補正を停止中")
	}
	mode, detail := "有効", "ハッシュのみ"
	if r.Paused {
		mode = "停止"
	}
	if r.Examples {
		detail = "末尾最大8文字"
	}
	fmt.Fprintf(w, "補正 %s / 前文 %s / 選び直し %d回 / 記録 %d件 / 連続2回以上 %d件\n", mode, detail, r.Misses, r.Count, r.Active)
	if action == "replay" {
		return replay(dir, r.Cases, w)
	}
	slices.SortStableFunc(r.Cases, func(a, b record) int { return b.Misses - a.Misses })
	for _, e := range r.Cases {
		fmt.Fprintf(w, "%s %s 同じ文脈で計%d回 %s〔%s%s〕直近 %s → %s (元%d位、連続%d回)\n", e.Updated.Local().Format("2006-01-02"), e.Key.Client, e.Misses, e.Left, e.Key.Word, e.Key.Okuri, e.First, e.Chosen, e.Rank, e.Support)
	}
	return nil
}

// 補正を通さず、ユーザー辞書も使わず、モデルが以前の選び直しを解けるか調べる。
func replay(dir string, cases []record, w io.Writer) error {
	c, err := net.DialTimeout("unix", filepath.Join(dir, "engine.sock"), time.Second)
	if err != nil {
		return err
	}
	defer c.Close()
	enc, dec := json.NewEncoder(c), json.NewDecoder(c)
	ask := func(q p.Request) (p.Response, error) {
		c.SetDeadline(time.Now().Add(3 * time.Second))
		var r p.Response
		if err := enc.Encode(q); err != nil {
			return r, err
		}
		if err := dec.Decode(&r); err != nil {
			return r, err
		}
		if r.ID != q.ID || r.Error != "" {
			return r, errors.New("再評価に失敗")
		}
		return r, nil
	}
	h, err := ask(p.Request{Op: p.OpHealth})
	if err != nil {
		return err
	}
	if h.Ready == nil || !*h.Ready {
		return errors.New("モデルの準備中")
	}
	total, ok := 0, 0
	for i, e := range cases {
		if e.Left == "" {
			continue
		}
		q := p.Request{ID: int64(i + 1), Op: p.OpLookup, NoUser: true, Client: e.Key.Client, Word: e.Key.Word, Okuri: e.Key.Okuri, Before: e.Left, Type: p.TypeNasi}
		if q.Okuri != "" {
			q.Type = p.TypeAri
		}
		r, err := ask(q)
		if err != nil {
			return err
		}
		total++
		if len(r.Candidates) > 0 && r.Candidates[0].Text == e.Chosen {
			ok++
		} else {
			got := "候補なし"
			if len(r.Candidates) > 0 {
				got = r.Candidates[0].Text
			}
			fmt.Fprintf(w, "%s〔%s%s〕第一候補 %s、確定 %s\n", e.Left, q.Word, q.Okuri, got, e.Chosen)
		}
	}
	fmt.Fprintf(w, "%s 補正・履歴なしで一致 %d/%d件、前文未保存 %d件\n", h.Model, ok, total, len(cases)-total)
	return nil
}
