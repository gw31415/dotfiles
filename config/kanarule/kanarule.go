// Package kanarule は macSKK の kana-rule.conf (dotfiles の files/kana-rule.conf) を読む。
// macSKK はこのファイルをそのまま使い、goda-skk と goda-anymotion (kasane) の設定モジュールは
// このパッケージで読むので、ローマ字表はこの1ファイルだけを直せばよい。
//
// 書式 (ファイル冒頭の説明のとおり): "#" で始まる行と空行は無視する。各行はカンマ区切りで
// 2〜5 列の「ローマ字, ひらがな, カタカナ, 半角カナ, 残すローマ字」。列の中のカンマは "&comma;"。
// "z " → 全角空白のように空白に意味がある行があるので、空白は削らない。
package kanarule

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// Rule は1行。Katakana と Hankaku は省略されると空 (macSKK はひらがなから作る)。
type Rule struct {
	From     string
	Hiragana string
	Katakana string
	Hankaku  string
	Feed     string // 未確定のまま残すローマ字 ("tt" → "っ" と "t")
}

// Path は dotfiles の files/kana-rule.conf。
func Path() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config/mise/files/kana-rule.conf")
}

// Load は path を読む。
func Load(path string) ([]Rule, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	rules, err := Parse(f)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return rules, nil
}

// Parse は kana-rule.conf の中身を読む。
func Parse(r io.Reader) ([]Rule, error) {
	var rules []Rule
	sc := bufio.NewScanner(r)
	for n := 1; sc.Scan(); n++ {
		line := strings.TrimSuffix(sc.Text(), "\r")
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		cols := strings.Split(line, ",")
		if len(cols) < 2 || len(cols) > 5 {
			return nil, fmt.Errorf("line %d: %d columns, not 2 to 5: %q", n, len(cols), line)
		}
		for i := range cols {
			cols[i] = strings.ReplaceAll(cols[i], "&comma;", ",")
		}
		cols = append(cols, make([]string, 5-len(cols))...)
		if cols[0] == "" || cols[1] == "" {
			return nil, fmt.Errorf("line %d: empty romaji or kana: %q", n, line)
		}
		rules = append(rules, Rule{From: cols[0], Hiragana: cols[1], Katakana: cols[2], Hankaku: cols[3], Feed: cols[4]})
	}
	return rules, sc.Err()
}

// IsKana は s がひらがなと長音記号だけでできているか。kasane の検索の読みに使えるのはこの行だけで、
// 句読点や記号の行 ("," → "、") まで渡すと記号そのものを探せなくなる。
func IsKana(s string) bool {
	for _, c := range s {
		if !(c >= 'ぁ' && c <= 'ゖ' || c == 'ー') {
			return false
		}
	}
	return s != ""
}
