package main

import (
	"context"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

// The Mac runs one iOS simulator at a time through simlock, and going around
// its queue needs Ama's approval. dotops simlock-guard, which Claude Code and
// Codex use as a hook, knows such commands; the relay asks the same binary, so
// the rule is written once (automation/internal/simguard).
//
// rex_exec asks it on the host the command runs on (execScript). The rex tool
// passes its arguments to a CLI, so what it can check is their text, here.
// A host without dotops, or with one that does not know --check, is not checked.

// guardPath is where dotops is installed on every host, below the home directory.
const guardPath = ".local/libexec/dotfiles/dotops"

const guardRefused = 3 // checkRefused in automation/internal/simguard

// guardRex refuses rex arguments that would type or start such a command.
func guardRex(ctx context.Context, argv []string, stdin string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	cmd := exec.CommandContext(ctx, filepath.Join(home, guardPath), "simlock-guard", "--check")
	cmd.Stdin = strings.NewReader(rexCommands(argv, stdin))
	cmd.Dir = os.TempDir() // The host's files are not here; only the text is checked.
	out, err := cmd.Output()
	var ee *exec.ExitError
	switch {
	case errors.As(err, &ee) && ee.ExitCode() == guardRefused:
		return errors.New(strings.TrimSpace(string(out)))
	case err != nil:
		log.Printf("simlock-guard: %v", err)
	}
	return nil
}

// rexCommands writes the commands that rex arguments may carry as one script:
// the program with its arguments after --, and each argument that is a command
// line by itself (send, sh -c).
func rexCommands(argv []string, stdin string) string {
	var lines []string
	if i := slices.Index(argv, "--"); i >= 0 {
		var words []string
		for _, a := range argv[i+1:] {
			words = append(words, "'"+strings.ReplaceAll(a, "'", `'\''`)+"'")
		}
		lines = append(lines, strings.Join(words, " "))
	}
	for _, a := range argv {
		if strings.ContainsAny(a, " \n") {
			lines = append(lines, a)
		}
	}
	if slices.Contains(argv, "send") {
		lines = append(lines, stdin) // rex send without TEXT sends its standard input.
	}
	return strings.Join(lines, "\n") + "\n"
}
