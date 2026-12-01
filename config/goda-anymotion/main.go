// goda-anymotion.vim の設定モジュール (元は goda-anymotion.vim の config/)。
// goda.vim がこのディレクトリからエンジン入りのバイナリをビルドする。
// 変えたら Neovim で :call goda_anymotion#build()。
package main

import (
	"os"
	"path/filepath"

	"github.com/Shougo/goda.vim/host"
	gk "github.com/gw31415/goda-kasane"

	"github.com/gw31415/goda-anymotion.vim/anymotion"
	"github.com/gw31415/goda-anymotion.vim/engine/kasane"
)

// myhugejisyo の Migemo compact 辞書 (mise run migemo が置く)。
// 無いマシンではローマ字→かなだけで引く。
func options() gk.Options {
	data := os.Getenv("XDG_DATA_HOME")
	if data == "" {
		home, _ := os.UserHomeDir()
		data = filepath.Join(home, ".local/share")
	}
	dict := filepath.Join(data, "myhugejisyo/migemo-compact-dict")
	if _, err := os.Stat(dict); err != nil {
		return gk.Options{Expander: gk.RomanKana}
	}
	return gk.Options{Expander: gk.Migemo, Dictionary: dict}
}

func main() {
	host.Main(anymotion.Plugin(map[string]anymotion.Engine{
		// goda_anymotion#jump(#{engine: 'goda:kasane'})
		"kasane": kasane.New(options()),
	}))
}
