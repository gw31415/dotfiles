// Package simguard は、エージェントが simlock を通さずに iOS シミュレーターを動かすコマンドを見分ける。
// Claude Code の PreToolUse hook (dotops simlock-guard) と、mcp.amas.dev の中継から使う。simlock を通したものと読むだけのものは黙って通す。
//
// 見るのはコマンドの文字と、そこから呼ばれるスクリプトの中身まで。安全の境界ではなく、うっかり
// 直接起こして 2 台目が動くのを止めるためのもの (届かない道は macos:ios-simulator スキルに書く)。
package simguard

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// スクリプトがスクリプトを呼ぶのを追う深さと、読む大きさの上限。
const maxDepth = 4
const maxScript = 256 << 10

type finder struct {
	found string
	// approved のときは、頭に bypass を付けたコマンドを承認済みとして通す。
	approved bool
}

// Check は止めるべきコマンドの短い説明を返す。無ければ空。
func Check(command, cwd string) string {
	f := &finder{}
	f.script(command, cwd, 0)
	return f.found
}

func (f *finder) script(src, cwd string, depth int) {
	if depth > maxDepth {
		return
	}
	commands(src, func(argv []string) {
		if argv[0] == "cd" && len(argv) > 1 && !strings.Contains(argv[1], unknown) {
			cwd = resolve(cwd, argv[1])
		}
		f.argv(argv, cwd, depth)
	})
}

func resolve(cwd, path string) string {
	if rest, ok := strings.CutPrefix(path, "~/"); ok {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, rest)
		}
	}
	if filepath.IsAbs(path) {
		return filepath.Clean(path)
	}
	return filepath.Join(cwd, path)
}

// 引数をそのまま別のコマンドとして動かすもの。値を取るオプションだけ書く。
var wrappers = map[string]string{
	"command": "", "builtin": "", "exec": "a", "nohup": "", "time": "", "noglob": "", "setsid": "", "stdbuf": "ioe",
	"nice": "n", "ionice": "cn", "caffeinate": "tw", "env": "uCSP", "sudo": "ugCDhpRTU", "xargs": "IELnPsRSJ",
	"timeout": "ks", "gtimeout": "ks", "arch": "", "watch": "nd", "flock": "wE",
}

func (f *finder) argv(argv []string, cwd string, depth int) {
	if f.found != "" || len(argv) == 0 || depth > maxDepth {
		return
	}
	name, args := filepath.Base(argv[0]), argv[1:]
	if f.approved && name == "env" && len(args) > 0 && args[0] == "SIMLOCK_BYPASS=1" {
		return
	}
	if values, ok := wrappers[name]; ok {
		i := 0
		for i < len(args) && (strings.HasPrefix(args[i], "-") || name == "env" && assignment.MatchString(args[i])) {
			if a := args[i]; len(a) == 2 && a != "--" && strings.Contains(values, a[1:]) {
				i++
			}
			i++
		}
		if name == "timeout" || name == "gtimeout" || name == "flock" {
			i++ // 秒数、ロックのファイル
		}
		if i < len(args) {
			f.argv(args[i:], cwd, depth+1)
		}
		return
	}
	switch {
	case strings.Contains(argv[0], "Simulator.app/") || strings.Contains(argv[0], "DeviceHub.app/"):
		f.found = name + " の起動"
	case name == "xcrun":
		f.xcrun(args, cwd, depth)
	case name == "simctl":
		f.simctl(args)
	case name == "xcodebuild":
		f.xcodebuild(args)
	case name == "simlock":
		f.simlock(args)
	case name == "open" || name == "osascript":
		for _, a := range args {
			if simulatorApp.MatchString(a) {
				f.found = name + " で Simulator / DeviceHub を開く操作"
			}
		}
	case name == "mise" || name == "rtx":
		// mise exec|x [道具...] -- コマンド
		for i, a := range args {
			if a == "--" && len(args) > 0 && (args[0] == "exec" || args[0] == "x") {
				f.argv(args[i+1:], cwd, depth+1)
				return
			}
		}
	case name == "eval":
		f.script(strings.Join(args, " "), cwd, depth+1)
	case shells[name]:
		for i, a := range args {
			if strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "--") && strings.HasSuffix(a, "c") {
				if i+1 < len(args) {
					f.script(args[i+1], cwd, depth+1)
				}
				return
			}
			if !strings.HasPrefix(a, "-") {
				f.file(a, cwd, depth)
				return
			}
		}
	case name == "source" || name == "." || interpreters[strings.TrimRight(name, "0123456789.")]:
		for _, a := range args {
			if !strings.HasPrefix(a, "-") {
				f.file(a, cwd, depth)
				return
			}
			if a == "-c" || a == "-e" {
				f.text(strings.Join(args, " "))
				return
			}
		}
	case strings.Contains(argv[0], "/"):
		f.file(argv[0], cwd, depth)
	}
}

var shells = map[string]bool{"sh": true, "bash": true, "zsh": true, "dash": true, "fish": true}
var interpreters = map[string]bool{"python": true, "node": true, "ruby": true, "perl": true, "swift": true, "bun": true, "deno": true}
var simulatorApp = regexp.MustCompile(`(?i)\b(Simulator|DeviceHub)(\.app)?\b|com\.apple\.(iphonesimulator|DeviceHub)`)

// file はコマンドが動かすスクリプトを読む。読めないもの・バイナリは見ない。
func (f *finder) file(path, cwd string, depth int) {
	if strings.Contains(path, unknown) || depth >= maxDepth {
		return
	}
	path = resolve(cwd, path)
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxScript {
		return
	}
	data, err := os.ReadFile(path)
	if err != nil || strings.Contains(string(data), "\x00") {
		return
	}
	src := string(data)
	first, _, _ := strings.Cut(src, "\n")
	before := f.found
	if strings.HasPrefix(first, "#!") && !strings.Contains(first, "sh") || !strings.HasPrefix(first, "#!") && !strings.HasSuffix(path, "sh") {
		f.text(src)
	} else {
		f.script(src, cwd, depth+1)
	}
	if before == "" && f.found != "" {
		f.found += " (" + filepath.Base(path) + " の中)"
	}
}

var simctlText = regexp.MustCompile(`(simlock\W+)?\bsimctl['"\s,]+([a-z_]+)`)

// text はシェルとして読めないもの (Python など) を文字で見る。
func (f *finder) text(src string) {
	for _, m := range simctlText.FindAllStringSubmatch(src, -1) {
		if m[1] == "" && !readOnly[m[2]] {
			f.found = "simctl " + m[2]
			return
		}
	}
}

func (f *finder) xcrun(args []string, cwd string, depth int) {
	for i := 0; i < len(args); i++ {
		switch a := args[i]; {
		case a == "-f" || a == "--find" || strings.HasPrefix(a, "--show-"):
			return
		case a == "-sdk" || a == "--sdk" || a == "-toolchain" || a == "--toolchain":
			i++
		case strings.HasPrefix(a, "-"):
		default:
			f.argv(args[i:], cwd, depth+1)
			return
		}
	}
}

// 見るだけの simctl。これ以外は端末を起こす・変える・使う。
var readOnly = map[string]bool{
	"": true, "help": true, "list": true, "listapps": true, "appinfo": true, "get_app_container": true, "getenv": true,
}

func (f *finder) simctl(args []string) {
	for i := 0; i < len(args); i++ {
		switch a := args[i]; {
		case a == "--set" || a == "--profiles":
			i++
		case a == "-h" || a == "--help":
			return
		case strings.HasPrefix(a, "-"):
		case readOnly[a] || a == "runtime" && i+1 < len(args) && args[i+1] == "list":
			return
		default:
			f.found = "simctl " + strings.ReplaceAll(a, unknown, "$")
			return
		}
	}
}

// xcodebuild は、テストのときだけ行き先のシミュレーターを起こす (build は起こさない)。
// simlock で借りた機体に向けるときは -DVTSimulatorSetLocation が付く。
func (f *finder) xcodebuild(args []string) {
	test, simulator := false, false
	for i, a := range args {
		switch {
		case a == "test" || a == "test-without-building":
			test = true
		case strings.HasPrefix(a, "-DVTSimulatorSetLocation="):
			// 変数の中身は見えない。貸し出しの JSON から取り出した場所として通す。
			if strings.Contains(a, unknown) || strings.Contains(a, ".simlock/") {
				return
			}
		case a == "-destination" && i+1 < len(args):
			d := strings.ReplaceAll(args[i+1], " ", "")
			if !strings.Contains(d, "platform=macOS") && !strings.Contains(d, "platform=iOS,") {
				simulator = true
			}
		}
	}
	if test && simulator {
		f.found = "xcodebuild test (シミュレーター)"
	}
}

// simlock を使うのは自由。同時 1 台の上限を変えるものと、ほかの作業の貸し出しまで終わらせるものだけ確かめる。
func (f *finder) simlock(args []string) {
	if len(args) == 0 {
		return
	}
	switch {
	case args[0] == "nuke":
		f.found = "simlock nuke (ほかの作業の貸し出しも終わる)"
	case args[0] == "release" && strings.Contains(strings.Join(args, " "), "--all"):
		f.found = "simlock release --all (ほかの作業の貸し出しも終わる)"
	case args[0] == "config" && len(args) > 1 && args[1] == "set":
		f.found = "simlock config set (同時 1 台などの設定の変更)"
	}
}
