// goda-skk.vim の設定モジュール。goda.vim がこのディレクトリから入力メソッドのバイナリをビルドする。
// 変えたら Neovim で :call goda_skk#build()。
package main

import (
	"bytes"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"

	"kanarule"

	"github.com/Shougo/goda-skk.vim/engine"
	"github.com/Shougo/goda.vim/host"
	"github.com/gw31415/neoskkd/neoskkdict"
)

// neoskkdSocket は neoskkd (config.oci.toml の tasks.neoskkd) のソケット。XDG_RUNTIME_DIR の
// 有無で既定の場所がずれないよう、サーバーと同じパスを明示する。
func neoskkdSocket() string {
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".local", "state", "neoskkd", "neoskkd.sock")
}

// handoffDir は goda のユーザー辞書のファイルを置く場所。neoskkd (config.toml の tasks.neoskkd) が
// --take-user-dict で取り込んではすぐ空にする受け渡し用のファイルなので、ディスクに残さない:
// Linux は tmpfs の /run/user/<uid>、Mac は tmpfs が無いので再起動で消えるユーザーの一時フォルダ。
// neoskkd の起動の手順と同じ場所にする (Neovim の環境変数に頼らない)。
func handoffDir() string {
	if runtime.GOOS == "darwin" {
		out, err := exec.Command("getconf", "DARWIN_USER_TEMP_DIR").Output()
		if err == nil && len(bytes.TrimSpace(out)) > 0 {
			return filepath.Join(string(bytes.TrimSpace(out)), "goda-skk")
		}
		return filepath.Join(os.TempDir(), "goda-skk")
	}
	return filepath.Join("/run/user", strconv.Itoa(os.Getuid()), "goda-skk")
}

// dictionaries: neoskkd だけ。myhugejisyo を文脈 (カーソルの前の文) で並べ替え、補完もここから。
// 学習はユーザー辞書のファイル経由で neoskkd が取り込み (--take-user-dict)、ファイルは空にされる
// (学習した語を無条件に先頭にせず、点数の一要素にするため)。
func dictionaries(nd *neoskkdict.Dictionary) []engine.Dictionary {
	return []engine.Dictionary{engine.Prefer(nd)}
}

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
	nd := neoskkdict.New(neoskkdict.Params{Socket: neoskkdSocket()})
	p, err := engine.New(engine.Config{
		Dictionaries: dictionaries(nd),
		// 学習した変換。neoskkd が --take-user-dict で同じファイルを取り込んで空にする (学習は neoskkd が持つ)。
		UserDictionary: filepath.Join(handoffDir(), "user-jisyo.utf8"),
		// 候補の固定・後回し (pin・demote) は残すので、受け渡しのファイルの隣 (既定) ではなく ~/.skk に置く。
		OrderFile:           "~/.skk/user-jisyo.utf8.order",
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
				// 候補の削除。goda は自分のユーザー辞書 (neoskkd に空にされている) からしか消さないので、
				// 下の neoskkdict.WithPurge が削除の確認 (Yes) を取り次いで neoskkd にも purge を送る。
				"X":     "purgeCandidate",
				"<c-e>": "",
				"<c-n>": "henkanForward",
				"<c-p>": "henkanBackward",
				"<bs>":  "henkanBackward",
				"<c-h>": "henkanBackward",
			},
		},
	})
	if err != nil {
		log.Fatal(err)
	}
	host.Main(neoskkdict.WithPurge(p, nd))
}
