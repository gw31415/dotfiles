package simguard

import (
	"regexp"
	"strings"
)

// 値を読めない語 ($X や $(...)) の目印。シェルの語には現れない文字を使う。
const unknown = "\x00"

// 語の頭に来ても、その後ろがコマンドのままのもの。
var reserved = map[string]bool{
	"if": true, "then": true, "elif": true, "else": true, "while": true, "until": true, "do": true, "!": true, "{": true, "time": true,
}

var assignment = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*\+?=`)
var name = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*|^[0-9@*#?$!-]`)

// commands はシェルの文を分け、動かすコマンドを 1 つずつ emit に渡す。引用符は外し、$( ) と ` ` の中も見る。
// 文法を全部は読まない (止めるかを決めるのに要る分だけ)。
func commands(src string, emit func(argv []string)) {
	var argv, heredocs []string
	var word strings.Builder
	inWord, skip, wantHeredoc := false, false, false

	endWord := func() {
		if !inWord {
			return
		}
		w := word.String()
		word.Reset()
		inWord = false
		switch {
		case wantHeredoc:
			heredocs = append(heredocs, strings.TrimPrefix(w, "-"))
			wantHeredoc = false
		case skip:
			skip = false
		default:
			argv = append(argv, w)
		}
	}
	endCommand := func() {
		endWord()
		skip, wantHeredoc = false, false
		run := argv
		argv = nil
		for len(run) > 0 && (reserved[run[0]] || assignment.MatchString(run[0])) {
			run = run[1:]
		}
		if len(run) > 0 && run[0] != "for" && run[0] != "case" && run[0] != "}" {
			emit(run)
		}
	}
	// dollar は $ から始まるものを読み、次の位置を返す。
	dollar := func(i int) int {
		rest := src[i+1:]
		switch {
		case strings.HasPrefix(rest, "("):
			end := closing(src, i+2, '(', ')')
			commands(src[i+2:end], emit)
			word.WriteString(unknown)
			return end + 1
		case strings.HasPrefix(rest, "{"):
			end := closing(src, i+2, '{', '}')
			word.WriteString(unknown + name.FindString(src[i+2:end]) + unknown)
			return end + 1
		}
		if n := name.FindString(rest); n != "" {
			word.WriteString(unknown + n + unknown)
			return i + 1 + len(n)
		}
		word.WriteByte('$')
		return i + 1
	}
	backtick := func(i int) int {
		end := i + 1
		for end < len(src) && src[end] != '`' {
			if src[end] == '\\' {
				end++
			}
			end++
		}
		end = min(end, len(src))
		commands(src[i+1:end], emit)
		word.WriteString(unknown)
		return end + 1
	}

	for i := 0; i < len(src); {
		switch c := src[i]; c {
		case '\\':
			if i+1 < len(src) && src[i+1] != '\n' {
				word.WriteByte(src[i+1])
				inWord = true
			}
			i += 2
		case '\'':
			inWord = true
			end := strings.IndexByte(src[i+1:], '\'')
			if end < 0 {
				end = len(src) - i - 1
			}
			word.WriteString(src[i+1 : i+1+end])
			i += end + 2
		case '"':
			inWord = true
			for i++; i < len(src) && src[i] != '"'; {
				switch {
				case src[i] == '\\' && i+1 < len(src):
					if src[i+1] != '\n' {
						word.WriteByte(src[i+1])
					}
					i += 2
				case src[i] == '$':
					i = dollar(i)
				case src[i] == '`':
					i = backtick(i)
				default:
					word.WriteByte(src[i])
					i++
				}
			}
			i++
		case '$':
			inWord = true
			i = dollar(i)
		case '`':
			inWord = true
			i = backtick(i)
		case '#':
			if inWord {
				word.WriteByte(c)
				i++
				continue
			}
			for i < len(src) && src[i] != '\n' {
				i++
			}
		case '<', '>':
			if strings.Trim(word.String(), "0123456789") == "" {
				word.Reset()
				inWord = false
			}
			endWord()
			switch {
			case i+1 < len(src) && src[i+1] == '(':
				end := closing(src, i+2, '(', ')')
				commands(src[i+2:end], emit)
				word.WriteString(unknown)
				inWord = true
				i = end + 1
			case strings.HasPrefix(src[i:], "<<<"):
				skip = true
				i += 3
			case strings.HasPrefix(src[i:], "<<"):
				wantHeredoc = true
				i += 2
			default:
				skip = true
				for i < len(src) && strings.IndexByte("<>&|", src[i]) >= 0 {
					i++
				}
			}
		case ' ', '\t', '\r':
			endWord()
			i++
		case '\n':
			endCommand()
			i++
			for _, mark := range heredocs {
				for i < len(src) {
					line, _, _ := strings.Cut(src[i:], "\n")
					i = min(i+len(line)+1, len(src))
					if strings.TrimLeft(line, "\t") == mark {
						break
					}
				}
			}
			heredocs = nil
		case '&':
			if i+1 < len(src) && src[i+1] == '>' { // &> ファイル
				endWord()
				i++
				continue
			}
			endCommand()
			i++
		case ';', '|', '(', ')':
			endCommand()
			i++
		default:
			word.WriteByte(c)
			inWord = true
			i++
		}
	}
	endCommand()
}

// closing は開いた括弧の対になる位置を返す。引用符の中の括弧は数えない。
func closing(src string, i int, open, shut byte) int {
	for depth := 1; i < len(src); i++ {
		switch src[i] {
		case '\\':
			i++
		case '\'', '"':
			quote := src[i]
			for i++; i < len(src) && src[i] != quote; i++ {
				if quote == '"' && src[i] == '\\' {
					i++
				}
			}
		case open:
			depth++
		case shut:
			if depth--; depth == 0 {
				return i
			}
		}
	}
	return len(src)
}
