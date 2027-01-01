// skk-feedback は確定された選び直しだけを、この端末での再順位付けに使う。
package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	p "github.com/gw31415/neoskkd/protocol"
)

const (
	lifetime = 90 * 24 * time.Hour
	window   = 30 * time.Second
	maxCases = 2048
)

type key struct{ Client, Word, Okuri, Context string }
type record struct {
	Key                   key
	Left                  string `json:",omitempty"`
	First, Chosen         string
	Rank, Misses, Support int
	Updated               time.Time
}
type state struct {
	Paused, Examples bool
	Salt             []byte
	Cases            []record
}
type pending struct {
	key
	left      string
	offered   []string
	at, until time.Time
}
type feedback struct {
	sync.Mutex
	state
	path    string
	pending map[uint64]pending
	recent  map[uint64]pending
	broken  bool
}

func fresh() state {
	s := state{Salt: make([]byte, 32)}
	rand.Read(s.Salt)
	return s
}
func openFeedback(path string) *feedback {
	f := &feedback{state: fresh(), path: path, pending: make(map[uint64]pending), recent: make(map[uint64]pending)}
	data, err := os.ReadFile(path)
	if err == nil {
		var saved state
		if json.Unmarshal(data, &saved) != nil || len(saved.Salt) != 32 {
			f.broken = true
		} else {
			f.state = saved
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		f.broken = true
	}
	f.expire(time.Now())
	return f
}

func (f *feedback) save() error {
	data, err := json.Marshal(f.state)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(f.path), ".skk-feedback-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if e := file.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), f.path)
}
func (f *feedback) commit() {
	if f.save() != nil {
		f.broken = true
	}
}
func (f *feedback) expire(now time.Time) {
	for id, v := range f.pending {
		if now.Sub(v.at) > window {
			delete(f.pending, id)
		}
	}
	for id, v := range f.recent {
		if now.After(v.until) {
			delete(f.recent, id)
		}
	}
	n := len(f.Cases)
	f.Cases = slices.DeleteFunc(f.Cases, func(v record) bool { return now.Sub(v.Updated) > lifetime })
	if n != len(f.Cases) && !f.broken {
		f.commit()
	}
}

func japanese(c rune) bool {
	return unicode.In(c, unicode.Han, unicode.Hiragana, unicode.Katakana) || c == 'ー' || c == '々'
}
func wordOK(s string) bool {
	return s != "" && len(s) <= 96 && strings.IndexFunc(s, func(c rune) bool { return !japanese(c) }) < 0
}
func leftContext(before string) string {
	r := []rune(strings.TrimSpace(before[strings.LastIndexAny(before, "\r\n")+1:]))
	i := len(r)
	for i > 0 && len(r)-i < 8 && japanese(r[i-1]) {
		i--
	}
	return string(r[i:])
}
func (f *feedback) lookup(id uint64, q p.Request, cs []p.Candidate, now time.Time) int {
	// 新しい検索、私用モード、候補なしのときも前回の対応付けを切る。
	delete(f.pending, id)
	if q.NoUser || f.broken || f.Paused || len(cs) < 2 || !wordOK(cs[0].Text) || cs[0].Kind != p.KindWord {
		return 0
	}
	if q.Client != "amacskk" && q.Client != "goda" {
		return 0
	}
	w := q.Word
	if q.Type == p.TypeAri {
		if len(w) < 2 || w[len(w)-1] < 'a' || w[len(w)-1] > 'z' || !wordOK(q.Okuri) {
			return 0
		}
		w = w[:len(w)-1]
	} else if q.Okuri != "" || (q.Type != "" && q.Type != p.TypeNasi) {
		return 0
	}
	if !wordOK(w) {
		return 0
	}
	left := leftContext(q.Before)
	if utf8.RuneCountInString(left) < 2 || cs[0].Score == nil {
		return 0
	}
	mac := hmac.New(sha256.New, f.Salt)
	mac.Write([]byte(left))
	k := key{q.Client, q.Word, q.Okuri, hex.EncodeToString(mac.Sum(nil))}
	v := pending{key: k, at: now, offered: make([]string, min(128, len(cs)))}
	if f.Examples {
		v.left = left
	}
	for i, c := range cs[:len(v.offered)] {
		if c.Kind == p.KindWord && wordOK(c.Text) {
			v.offered[i] = c.Text
		}
	}
	// 短い助詞だけ、文頭、明示的な文脈なしの順位には介入しない。
	promote := 0
	for _, e := range f.Cases {
		if e.Key != k || e.Support < 2 || now.Sub(e.Updated) > lifetime {
			continue
		}
		if i := slices.Index(v.offered, e.Chosen); i > 0 {
			promote = i
			copy(v.offered[1:i+1], v.offered[:i])
			v.offered[0] = e.Chosen
		}
		break
	}
	f.pending[id] = v
	return promote
}
func (f *feedback) confirm(v pending, chosen string) {
	if chosen == "" || f.broken || f.Paused {
		return
	}
	rank := slices.Index(v.offered, chosen)
	if rank < 0 {
		return
	}
	i := slices.IndexFunc(f.Cases, func(e record) bool { return e.Key == v.key })
	var e record
	if i >= 0 {
		e = f.Cases[i]
	}
	if rank == 0 {
		// 通常の確定を記録しない。選び直しの間に別の表記が選ばれたら連続回数をリセット。
		if i >= 0 && e.Chosen != chosen && e.Support > 0 {
			f.Cases[i].Support = 0
			f.commit()
		}
		return
	}
	if i >= 0 {
		f.Cases = slices.Delete(f.Cases, i, i+1)
	}
	if e.Chosen != chosen {
		e.Support = 0
	}
	e.Key, e.Left, e.First, e.Chosen = v.key, v.left, v.offered[0], chosen
	e.Updated, e.Rank = v.at, rank+1
	e.Misses++
	e.Support++
	f.Cases = append(f.Cases, e)
	if len(f.Cases) > maxCases {
		f.Cases = slices.Delete(f.Cases, 0, 1)
	}
	f.commit()
}

// amacSKK は同じ接続の learn、goda は下の辞書の追加分で確定を照合する。
func (f *feedback) observe(id uint64, q p.Request, r p.Response, now time.Time) int {
	f.Lock()
	defer f.Unlock()
	if q.NoUser || r.Error != "" || r.ID != q.ID {
		delete(f.pending, id)
		delete(f.recent, id)
		return 0
	}
	if q.Op == p.OpLookup || q.Op == p.OpComplete {
		f.retire(id, now)
	}
	switch q.Op {
	case p.OpLookup:
		return f.lookup(id, q, r.Candidates, now)
	case p.OpLearn:
		v, ok := f.pending[id]
		delete(f.pending, id)
		if ok && q.Client == "amacskk" && q.Client == v.Client && q.Word == v.Word && q.Okuri == v.Okuri && q.Candidate != nil && now.Sub(v.at) <= window {
			f.confirm(v, q.Candidate.Text)
		}
	case p.OpRegister, p.OpComplete, p.OpPurge:
		delete(f.pending, id)
		if q.Op == p.OpPurge && !f.broken && q.Candidate != nil {
			match := func(k key) bool { return k.Client == q.Client && k.Word == q.Word }
			for _, m := range []map[uint64]pending{f.pending, f.recent} {
				for id, v := range m {
					if match(v.key) && slices.Contains(v.offered, q.Candidate.Text) {
						delete(m, id)
					}
				}
			}
			n := len(f.Cases)
			f.Cases = slices.DeleteFunc(f.Cases, func(e record) bool {
				return match(e.Key) && (e.Chosen == q.Candidate.Text || e.First == q.Candidate.Text)
			})
			if len(f.Cases) != n {
				f.commit()
			}
		}
	}
	return 0
}
