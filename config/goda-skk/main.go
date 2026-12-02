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
	table := make([]engine.Rule, len(rules))
	for i, r := range rules {
		table[i] = engine.Rule{From: r.From, Kana: r.Hiragana, Feed: r.Feed}
	}
	return engine.RomTable.With(table...)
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
