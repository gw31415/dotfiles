package simguard

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func write(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
}

func TestCheck(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "scripts/test.sh"), "#!/bin/sh\nset -eu\nxcodebuild -scheme App \\\n  -destination \"${DEST:-platform=iOS Simulator,name=iPad}\" \\\n  test\n")
	write(t, filepath.Join(dir, "scripts/outer.sh"), "cd \"$(dirname \"$0\")\"\nsh scripts/test.sh\n")
	write(t, filepath.Join(dir, "tools/import.py"), "import subprocess\nsubprocess.run(['xcrun','simctl','spawn',udid,'x'])\n")
	write(t, filepath.Join(dir, "tools/ok.py"), "run(['simlock', 'simctl', 'spawn', udid])\nrun(['xcrun','simctl','list'])\n")
	write(t, filepath.Join(dir, "README.md"), "xcrun simctl boot X\n")

	stop := []string{
		"xcrun simctl boot 'iPhone 17'",
		"/usr/bin/xcrun -sdk iphonesimulator simctl install booted App.app",
		"cd /tmp && FOO=bar timeout 30 xcrun simctl launch booted a.b",
		"xcrun simctl --set ~/.simlock/devices/ios boot X",
		"sh -c \"xcrun simctl shutdown all\"",
		"bash -lc 'for i in 1 2; do xcrun simctl boot $i; done'",
		"UDID=$(xcrun simctl create a b c)",
		"echo `xcrun simctl erase all`",
		"if true; then nohup xcrun simctl boot X >/dev/null 2>&1 & fi",
		"xcrun simctl list | grep X; xcrun simctl boot X",
		"cat <<EOF\nfoo\nEOF\nxcrun simctl boot X",
		"xcrun simctl $CMD X",
		"xcodebuild test -scheme A -destination 'platform=iOS Simulator,name=iPhone 17'",
		"xcodebuild -scheme A -destination \"$DEST\" test-without-building",
		"mise exec -- xcrun simctl boot X",
		"env DEVELOPER_DIR=/x xcrun simctl boot X",
		"open -a Simulator",
		"open /Applications/Xcode.app/Contents/Applications/DeviceHub.app",
		"osascript -e 'tell application \"Simulator\" to activate'",
		"/Applications/Xcode.app/Contents/Applications/DeviceHub.app/Contents/MacOS/DeviceHub &",
		"scripts/test.sh",
		"sh ./scripts/test.sh",
		"cd scripts && ./test.sh",
		"python3 tools/import.py x",
		"simlock nuke", "simlock config set capacity '{}'", "simlock release --all",
	}
	for _, c := range stop {
		if Check(c, dir) == "" {
			t.Errorf("通してしまう: %s", c)
		}
	}
	pass := []string{
		"simlock lease --platform ios --device 'iPhone 17' --detach",
		"simlock simctl install $UDID App.app && simlock simctl launch $UDID a.b",
		"simlock release lse_1; simlock status; simlock config get capacity",
		"xcrun simctl list devices", "xcrun simctl", "xcrun simctl --set x list", "xcrun --find simctl",
		"xcodebuild build -scheme A -destination 'platform=iOS Simulator,id=X'",
		"xcodebuild test -scheme A -destination 'platform=iOS Simulator,id=X' -DVTSimulatorSetLocation=\"$SIMLOCK_IOS_DEVICE_SET\"",
		"xcodebuild test -scheme A -destination \"platform=iOS Simulator,id=$UDID\" -DVTSimulatorSetLocation=\"$SET\"",
		"xcodebuild test -scheme A -destination 'platform=macOS'",
		"xcodebuild test -scheme A -destination 'platform=iOS,id=REAL'",
		"git commit -m 'xcrun simctl boot を消す'",
		"grep -rn 'simctl boot' .", "echo xcrun simctl boot X", "rg simctl # xcrun simctl boot",
		"cat > a.md <<'EOF'\nxcrun simctl boot X\nEOF", "cat README.md",
		"open App.xcodeproj", "open -a Safari", "python3 tools/ok.py", "python3 -c 'print(1)'", "missing/file.sh", "", "'",
	}
	for _, c := range pass {
		if got := Check(c, dir); got != "" {
			t.Errorf("止めてしまう: %s (%s)", c, got)
		}
	}
	if got := Check("sh scripts/outer.sh", dir); !strings.Contains(got, "test.sh の中") {
		t.Errorf("スクリプトの先を追えない: %q", got)
	}
}

func TestHook(t *testing.T) {
	run := func(in string, args ...string) (string, int) {
		var out bytes.Buffer
		code := Hook(args, strings.NewReader(in), &out, io.Discard)
		return out.String(), code
	}
	out, code := run(`{"tool_name":"Bash","cwd":"/","tool_input":{"command":"xcrun simctl boot X"}}`)
	if code != 0 || !strings.Contains(out, `"permissionDecision":"ask"`) || !strings.Contains(out, "simctl boot") {
		t.Fatal(code, out)
	}
	if out, _ := run(`{"tool_name":"mcp__xcode__DeviceInteractionStartSession","tool_input":{}}`); !strings.Contains(out, "ask") {
		t.Fatal(out)
	}
	if out, code := run(`{"tool_name":"Bash","tool_input":{"command":"simlock status"}}`); out != "" || code != 0 {
		t.Fatal(code, out)
	}
	const id = "01234567-89AB-CDEF-0123-456789ABCDEF"
	for command, stopped := range map[string]bool{
		"xcrun simctl shutdown " + id:                                         false,
		"/usr/bin/xcrun simctl delete " + id + " " + id:                       false,
		"xcrun simctl delete all":                                             true,
		"xcrun simctl shutdown booted":                                        true,
		"xcrun simctl delete unavailable":                                     true,
		"xcrun simctl delete " + id + " all":                                  true,
		"xcrun simctl --set custom delete " + id:                              true,
		"xcrun simctl delete " + id + "; xcrun simctl boot X":                 true,
		"xcrun simctl erase " + id:                                            true,
		"xcodebuild test -destination 'platform=iOS Simulator,id=" + id + "'": true,
		"xcrun simctl boot X":                                                 true,
		"env SIMLOCK_BYPASS=1 xcrun simctl boot X":                            false,
		"env SIMLOCK_BYPASS=1 xcrun simctl boot $X":                           true,
		"env SIMLOCK_BYPASS=1 xcrun simctl boot X > log":                      true,
		"env SIMLOCK_BYPASS=1 true && xcrun simctl boot X":                    true,
		"echo env SIMLOCK_BYPASS=1; xcrun simctl boot X":                      true,
		"simlock simctl boot X":                                               false,
	} {
		out, _ := run(`{"tool_name":"Bash","tool_input":{"command":"`+command+`"}}`, "--codex")
		if strings.Contains(out, `"deny"`) != stopped {
			t.Errorf("Codex: %s: %s", command, out)
		}
	}
	if _, code := run(`{`); code != 1 {
		t.Fatal("壊れた入力")
	}
}

func TestCheckForRelay(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "test.sh"), "xcrun simctl boot X\n")
	t.Chdir(dir)
	for command, want := range map[string]int{
		"simlock lease --platform ios && simlock simctl boot X": 0,
		"xcrun simctl list":                                                 0,
		"xcrun simctl boot X":                                               checkRefused,
		"cd . && ./test.sh":                                                 checkRefused,
		"env SIMLOCK_BYPASS=1 xcrun simctl boot X":                          0,
		"sh -c 'env SIMLOCK_BYPASS=1 xcrun simctl boot X'":                  0,
		"env SIMLOCK_BYPASS=1 xcrun simctl boot X; xcrun simctl shutdown X": checkRefused,
	} {
		var out, errs bytes.Buffer
		if got := Hook([]string{"--check"}, strings.NewReader(command+"\n"), &out, &errs); got != want {
			t.Errorf("%q: %d, want %d (%s%s)", command, got, want, out.String(), errs.String())
		}
		if want != 0 && !strings.Contains(out.String(), "simlock lease") {
			t.Errorf("%q: 使い方の案内が無い: %q", command, out.String())
		}
	}
}
