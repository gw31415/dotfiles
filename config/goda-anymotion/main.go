// goda-anymotion.vim の設定モジュール (元は goda-anymotion.vim の config/)。
// goda.vim がこのディレクトリからエンジン入りのバイナリをビルドする。
// 変えたら Neovim で :call goda_anymotion#build()。
package main

import (
	"log"
	"os"
	"path/filepath"

	"kanarule"

	"github.com/Shougo/goda.vim/host"
	gk "github.com/gw31415/kasane/go"

	"github.com/gw31415/goda-anymotion.vim/anymotion"
	"github.com/gw31415/goda-anymotion.vim/engines/kasane"
)

// ローマ字表は macSKK・goda-skk と同じ dotfiles の files/kana-rule.conf を起動時に読み、
// かなになる行で kasane の既定の表の同じキーを置き換える。句読点や記号の行は使わず
// (記号そのものを探せなくなる)、残すローマ字 ("tt" → "っ" と "t") の行も使わない
// (促音は kasane の既定の表が読む)。表を変えたら Neovim を開き直せば効き、ビルドし直しは要らない。
func romajiRules() []gk.RomajiRule {
	rules, err := kanarule.Load(kanarule.Path())
	if err != nil {
		log.Printf("%v (既定の表を使う)", err)
		return nil
	}
	var out []gk.RomajiRule
	for _, r := range rules {
		if r.Feed == "" && kanarule.IsKana(r.Hiragana) {
			out = append(out, gk.RomajiRule{Op: gk.RomajiReplace, Key: r.From, Kana: []string{r.Hiragana}})
		}
	}
	return out
}

// 本文の漢字に読みを付ける Lindera IPADIC (mise run ipadic が置く)。
// 無いマシンではローマ字→かなだけで引く。
func options() gk.Options {
	opts := gk.Options{Expander: gk.RomanKana, RomajiRules: romajiRules()}
	data := os.Getenv("XDG_DATA_HOME")
	if data == "" {
		home, _ := os.UserHomeDir()
		data = filepath.Join(home, ".local/share")
	}
	ipadic := filepath.Join(data, "lindera-ipadic")
	if _, err := os.Stat(ipadic); err == nil {
		opts.ReadingDictionary = ipadic
	}
	return opts
}

func main() {
	host.Main(anymotion.Plugin(map[string]anymotion.Engine{
		// goda_anymotion#jump(#{engine: 'goda:kasane'})
		"kasane": kasane.New(options()),
	}))
}
