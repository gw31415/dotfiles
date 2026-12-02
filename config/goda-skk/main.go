// goda-skk.vim の設定モジュール。goda.vim がこのディレクトリから入力メソッドのバイナリをビルドする。
// 変えたら Neovim で :call goda_skk#build()。
package main

import (
	"log"

	"kanarule"

	"github.com/Shougo/goda-skk.vim/dictionary/skkserv"
	"github.com/Shougo/goda-skk.vim/engine"
)

// ローマ字表は macSKK と同じ dotfiles の files/kana-rule.conf を起動時に読み、既定の表に重ねる
// (既定の表の機能キー、" " の変換や "q" のカタカナ切り替えなどはそのまま残る)。
// goda-anymotion も同じファイルを読む。表を変えたら Neovim を開き直せば効き、ビルドし直しは要らない。
func kanaTable() *engine.KanaTable {
	path := kanarule.Path()
	rules, err := kanarule.Load(path)
	if err != nil {
		log.Printf("%v (既定の表を使う)", err)
		return engine.RomTable
	}
	// 既定の表の機能キー ("q" のカタカナ切り替えなど) で始まる行 (kana-rule.conf の "qa" → "くぁ" など) は
	// 使わない。入れると "q" が次の文字を待つようになり、"qa" がアにならない。
	funcs := map[string]bool{}
	for _, r := range engine.RomTable.Rules() {
		if r.Func != "" {
			funcs[r.From] = true
		}
	}
	var table []engine.Rule
	for _, r := range rules {
		if shadowsFunc(r.From, funcs) {
			continue
		}
		table = append(table, engine.Rule{From: r.From, Kana: r.Hiragana, Feed: r.Feed})
	}
	return engine.RomTable.With(table...)
}

func shadowsFunc(from string, funcs map[string]bool) bool {
	for i := 1; i < len(from); i++ {
		if funcs[from[:i]] {
			return true
		}
	}
	return false
}

func main() {
	engine.Main(engine.Config{
		Dictionaries: []engine.Dictionary{
			// myhugejisyo (118 MB、SKK-JISYO.L の見出しを全部含む) は Neovim ごとに読まず、
			// 共有の SKK サーバー (config/skkserv) から引く。
			skkserv.New(skkserv.Params{Addr: "127.0.0.1:1178", Encoding: "utf-8"}),
		},
		// 学習した変換。共有の SKK サーバーもこのファイルを読み、macSKK に渡す (config.toml の tasks.skkserv)。
		// 候補の固定・後回し (pin・demote) は同じ名前に .order を付けたファイル。
		UserDictionary:      "~/.skk/user-jisyo.utf8",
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
