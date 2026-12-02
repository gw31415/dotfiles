// goda-skk.vim の設定モジュール。goda.vim がこのディレクトリから入力メソッドのバイナリをビルドする。
// 変えたら Neovim で :call goda_skk#build()。
package main

import (
	_ "embed"
	"encoding/json"
	"log"
	"sort"

	"github.com/Shougo/goda-skk.vim/dictionary/skkserv"
	"github.com/Shougo/goda-skk.vim/engine"
)

// Dvorak 用のローマ字表。goda-anymotion にも nvim_lua/dvorakjp.lua から同じ表を渡している。
//
//go:embed kana_dvorak.json
var kanaDvorak []byte

func kanaTable() *engine.KanaTable {
	var m map[string]string
	if err := json.Unmarshal(kanaDvorak, &m); err != nil {
		log.Printf("kana_dvorak.json: %v (既定の表を使う)", err)
		return engine.RomTable
	}
	rules := make([]engine.Rule, 0, len(m))
	for from, kana := range m {
		rules = append(rules, engine.Rule{From: from, Kana: kana})
	}
	sort.Slice(rules, func(i, j int) bool { return rules[i].From < rules[j].From })
	return engine.RomTable.With(rules...)
}

func main() {
	engine.Main(engine.Config{
		Dictionaries: []engine.Dictionary{
			engine.NewJisyo("~/.skk/SKK-JISYO.L", ""),
			// myhugejisyo (118 MB) は Neovim ごとに読まず、共有の SKK サーバー (config/skkserv) から引く。
			// サーバーが落ちていても L だけで動く。
			skkserv.New(skkserv.Params{Addr: "127.0.0.1:1178", Encoding: "utf-8"}),
		},
		// skkeleton の既定のユーザー辞書を引き継ぐ。
		UserDictionary:      "~/.skkeleton",
		KanaTable:           kanaTable(),
		MarkerHenkan:        new("▹"),
		MarkerHenkanSelect:  new("▸"),
		SelectCandidateKeys: "aoeuhtn",
		EggLikeNewline:      true,
		Keymaps: map[string]map[string]string{
			"input": {
				"<c-e>": "",
				"<c-n>": "henkanFirst",
			},
			"henkan": {
				"<c-e>": "",
				"<c-n>": "henkanForward",
				"<c-p>": "henkanBackward",
				"<bs>":  "henkanBackward",
				"<c-h>": "henkanBackward",
			},
		},
	})
}
