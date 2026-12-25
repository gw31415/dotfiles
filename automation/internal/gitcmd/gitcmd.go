// Package gitcmd builds Git commands without choosing a trust policy for the caller.
package gitcmd

import (
	"context"
	"os/exec"
	"slices"
	"strings"
)

// Environment inherits the process environment, optionally dropping all GIT_*
// variables before appending overrides. As in os/exec, the last value wins.
type Environment struct {
	DropGit bool
	Set     []string
}

func (e Environment) Command(args ...string) *exec.Cmd {
	return e.CommandContext(context.Background(), args...)
}

func (e Environment) CommandContext(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", args...)
	env := cmd.Environ()
	if e.DropGit {
		env = slices.DeleteFunc(env, func(v string) bool { return strings.HasPrefix(v, "GIT_") })
	}
	cmd.Env = append(env, e.Set...)
	return cmd
}
