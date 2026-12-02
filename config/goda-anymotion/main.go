// goda-anymotion.vim の設定モジュール (元は goda-anymotion.vim の config/)。
// goda.vim がこのディレクトリからエンジン入りのバイナリをビルドする。
// 変えたら Neovim で :call goda_anymotion#build()。
package main

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"sort"

	"github.com/Shougo/goda.vim/host"
	gk "github.com/gw31415/kasane/go"

	"github.com/gw31415/goda-anymotion.vim/anymotion"
	"github.com/gw31415/goda-anymotion.vim/engines/kasane"
)

// Dvorak 用のローマ字表 (ローマ字 → かな)。dotfiles の files/romaji-dvorak.json を起動時に読み、
// kasane の既定の表の同じキーを置き換える (goda-skk も同じファイルを読む)。
// 表を変えたら Neovim を開き直せば効き、ビルドし直しは要らない。
func romajiRules() []gk.RomajiRule {
	home, _ := os.UserHomeDir()
	path := filepath.Join(home, ".config/mise/files/romaji-dvorak.json")
	var m map[string]string
	b, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(b, &m)
	}
	if err != nil {
		log.Printf("%s: %v (既定の表を使う)", path, err)
		return nil
	}
	rules := make([]gk.RomajiRule, 0, len(m))
	for key, kana := range m {
		rules = append(rules, gk.RomajiRule{Op: gk.RomajiReplace, Key: key, Kana: []string{kana}})
	}
	sort.Slice(rules, func(i, j int) bool { return rules[i].Key < rules[j].Key })
	return rules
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
