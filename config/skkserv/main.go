// 大きな SKK 辞書 (myhugejisyo) を 1 プロセスに載せて、Neovim の goda-skk から共有する SKK サーバー。
// goda-skk の辞書パーサ (engine.NewJisyo) をそのまま使うので、直接読んだときと結果が同じ。
// 文字コードは UTF-8 (goda-skk 側は skkserv.Params{Encoding: "utf-8"})。127.0.0.1 だけで待つ。
//
// 使い方: skkserv [-addr 127.0.0.1:1178] 辞書ファイル...
// 辞書ファイルは無くても起動する (現れたら読む)。更新 (mise run jisyo) は 1 分以内に読み直す。
//
// プロトコル (skkserv): "0" 切断、"1読み " 変換 ("1/候補/…/\n"、無ければ "4読み \n")、
// "2" 版、"3" ホスト名、"4前方 " 補完 ("1/読み/…/\n")。
package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/Shougo/goda-skk.vim/engine"
)

const (
	version = "goda-skk-skkserv.0.1 "
	// 補完で返す読みの上限 (goda-skk 側の MaxCompletions は既定 30)。
	maxCompletions = 100
	// 1 要求の上限。これより長い行は切断する。
	maxRequest = 4096
	pollInterval = time.Minute
)

// dict は読み込み済みの辞書。差し替えは atomic に行う。
type dict struct {
	files []*engine.Jisyo
}

func (d *dict) lookup(word string) []string {
	typ := engine.OkuriNasi
	// 送りありの見出しは「かな + 英小文字 1 字」("おおi")。英字だけの見出し ("io"、"Knuth") は送りなし。
	if last := word[len(word)-1]; last >= 'a' && last <= 'z' && utf8.RuneCountInString(word) > 1 {
		if r, _ := utf8.DecodeLastRuneInString(word[:len(word)-1]); r >= utf8.RuneSelf {
			typ = engine.OkuriAri
		}
	}
	var out []string
	seen := map[string]bool{}
	for _, f := range d.files {
		cs, err := f.Lookup(context.Background(), typ, word)
		if err != nil {
			continue
		}
		for _, c := range cs {
			if !seen[c] {
				seen[c] = true
				out = append(out, c)
			}
		}
	}
	return out
}

func (d *dict) complete(prefix string) []string {
	var out []string
	seen := map[string]bool{}
	for _, f := range d.files {
		es, err := f.Complete(context.Background(), prefix)
		if err != nil {
			continue
		}
		for _, e := range es {
			if len(out) == maxCompletions {
				return out
			}
			if !seen[e.Word] {
				seen[e.Word] = true
				out = append(out, e.Word)
			}
		}
	}
	return out
}

// stamp は辞書ファイルの更新を見分ける印 (無いファイルは空)。
func stamp(paths []string) string {
	var b strings.Builder
	for _, p := range paths {
		if st, err := os.Stat(p); err == nil {
			fmt.Fprintf(&b, "%s:%d:%d;", p, st.Size(), st.ModTime().UnixNano())
		}
	}
	return b.String()
}

func load(paths []string) *dict {
	d := &dict{}
	for _, p := range paths {
		if _, err := os.Stat(p); err != nil {
			continue
		}
		t := time.Now()
		f := engine.NewJisyo(p, "")
		if err := f.Init(context.Background()); err != nil {
			log.Printf("%s: %v", p, err)
			continue
		}
		log.Printf("loaded %s (%v)", p, time.Since(t).Round(time.Millisecond))
		d.files = append(d.files, f)
	}
	return d
}

func serve(conn net.Conn, cur *atomic.Pointer[dict]) {
	defer conn.Close()
	r := bufio.NewReaderSize(conn, maxRequest)
	w := bufio.NewWriter(conn)
	for {
		cmd, err := r.ReadByte()
		if err != nil {
			return
		}
		switch cmd {
		case '0':
			return
		case '2':
			w.WriteString(version)
		case '3':
			host, _ := os.Hostname()
			w.WriteString(host + ":127.0.0.1: ")
		case '1', '4':
			// 見出しは空白 (クライアントによっては改行) で終わる。
			line, err := r.ReadSlice(' ')
			if err != nil {
				return
			}
			word := strings.TrimRight(string(line), " \r\n")
			if word == "" {
				w.WriteString("4\n")
				break
			}
			d := cur.Load()
			var res []string
			if cmd == '1' {
				res = d.lookup(word)
			} else {
				res = d.complete(word)
			}
			if len(res) == 0 {
				w.WriteString("4" + word + " \n")
			} else {
				w.WriteString("1/" + strings.Join(res, "/") + "/\n")
			}
		case '\r', '\n', ' ':
			continue
		default:
			return
		}
		if err := w.Flush(); err != nil {
			return
		}
	}
}

func main() {
	addr := flag.String("addr", "127.0.0.1:1178", "listen address")
	flag.Parse()
	paths := flag.Args()
	if len(paths) == 0 {
		log.Fatal("usage: skkserv [-addr host:port] dictionary...")
	}
	for i, p := range paths {
		if strings.HasPrefix(p, "~/") {
			home, _ := os.UserHomeDir()
			paths[i] = home + p[1:]
		}
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("listening on %s", *addr)

	// 読み込み (myhugejisyo で数秒) の間も空の辞書で応える。待たせるとクライアントがタイムアウトする。
	var cur atomic.Pointer[dict]
	cur.Store(&dict{})
	go func() {
		last := stamp(paths)
		cur.Store(load(paths))
		for range time.Tick(pollInterval) {
			if s := stamp(paths); s != last {
				last = s
				cur.Store(load(paths))
			}
		}
	}()

	for {
		conn, err := ln.Accept()
		if err != nil {
			log.Print(err)
			continue
		}
		go serve(conn, &cur)
	}
}
