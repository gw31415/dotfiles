package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/fsnotify/fsnotify"
)

type operation struct {
	Kind, Dev, Midashi, Block, Word string
	T                               int64
	Ari                             bool
}

// ファイル通知が次の入力より遅れた場合に限り、直前の検索にも照合する。
func (f *feedback) retire(id uint64, now time.Time) {
	if v, ok := f.pending[id]; ok && v.Client == "goda" {
		v.until = now.Add(500 * time.Millisecond)
		f.recent[id] = v
	}
	delete(f.pending, id)
}
func (f *feedback) goda(op operation, device string) {
	// 送りありは送りブロックと通常行の両方が来るので前者だけを見る。
	if device == "" || op.Dev != device || op.Kind != "confirm" || op.Ari != (op.Block != "") {
		return
	}
	f.Lock()
	defer f.Unlock()
	var matches []pending
	for _, m := range []map[uint64]pending{f.pending, f.recent} {
		for id, v := range m {
			if !v.until.IsZero() && time.Unix(0, op.T).After(v.until) {
				continue
			}
			elapsed := time.Unix(0, op.T).Sub(v.at)
			if v.Client != "goda" || v.Word != op.Midashi || elapsed < 0 || elapsed > window {
				continue
			}
			_, size := utf8.DecodeRuneInString(v.Okuri)
			if v.Okuri[:size] == op.Block {
				matches = append(matches, v)
				delete(m, id)
			}
		}
	}
	// 複数のエディタが同じ読みを変換中なら、どちらの確定か推測しない。
	if len(matches) == 1 {
		f.confirm(matches[0], op.Word)
	}

}

// 起動前の記録は読まない。圧縮・置換されたときは新しい末尾から始める。
func (f *feedback) watch(ctx context.Context, dir string) {
	path := filepath.Join(dir, "userdict-goda.jsonl")
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		log.Print("goda の監視を開始できません")
		return
	}
	defer watcher.Close()
	if err = watcher.Add(dir); err != nil {
		log.Print("goda の監視を開始できません")
		return
	}
	prev, _ := os.Stat(path)
	var offset int64
	if prev != nil {
		offset = prev.Size()
	}
	for {
		select {
		case <-ctx.Done():
			return
		case _, ok := <-watcher.Errors:
			if !ok {
				return
			}
			log.Print("goda の変更通知を受信できません")
		case ev, ok := <-watcher.Events:
			if !ok {
				return
			}
			if ev.Name != path || !ev.Has(fsnotify.Write) && !ev.Has(fsnotify.Create) {
				continue
			}
		}
		func() {
			file, err := os.Open(path)
			if err != nil {
				return
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				return
			}
			if (prev != nil && !os.SameFile(prev, info)) || offset > info.Size() || info.Size()-offset > 1<<20 {
				offset = info.Size()
			}
			prev = info
			if offset == info.Size() {
				return
			}
			data, err := io.ReadAll(io.NewSectionReader(file, offset, info.Size()-offset))
			if err != nil {
				return
			}
			dev, err := os.ReadFile(filepath.Join(dir, "device"))
			if err != nil {
				return
			}
			for {
				b, tail, ok := bytes.Cut(data, []byte{'\n'})
				if !ok {
					break
				}
				offset += int64(len(b) + 1)
				var op operation
				if json.Unmarshal(b, &op) == nil {
					f.goda(op, strings.TrimSpace(string(dev)))
				}
				data = tail
			}
		}()
	}
}
