package dispatch

import (
	"fmt"
	"io"
	"slices"
)

// Command は固定のテーブルから呼ばれる。入力を実行ファイル名やシェル式にしない。
type Command func(args []string, stdin io.Reader, stdout, stderr io.Writer) int

func Run(args []string, stdin io.Reader, stdout, stderr io.Writer, commands map[string]Command) int {
	if len(args) > 0 {
		if command, ok := commands[args[0]]; ok {
			return command(args[1:], stdin, stdout, stderr)
		}
	}
	dst := stderr
	code := 2
	switch {
	case len(args) == 1 && (args[0] == "--help" || args[0] == "-h"):
		dst = stdout
		code = 0
	case len(args) > 0:
		fmt.Fprintf(dst, "dotops: unknown subcommand %q\n", args[0])
	}
	fmt.Fprintln(dst, "usage: dotops <subcommand> [args]")
	names := make([]string, 0, len(commands))
	for name := range commands {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		fmt.Fprintf(dst, "  %s\n", name)
	}
	return code
}
