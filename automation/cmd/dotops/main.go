package main

import (
	"fmt"
	"io"
	"os"

	"github.com/gw31415/dotfiles/automation/internal/adhocindex"
	"github.com/gw31415/dotfiles/automation/internal/agentworktree"
	"github.com/gw31415/dotfiles/automation/internal/awake"
	"github.com/gw31415/dotfiles/automation/internal/continuation"
	"github.com/gw31415/dotfiles/automation/internal/disktidy"
	"github.com/gw31415/dotfiles/automation/internal/dispatch"
	"github.com/gw31415/dotfiles/automation/internal/home"
	"github.com/gw31415/dotfiles/automation/internal/homeaudit"
	"github.com/gw31415/dotfiles/automation/internal/hooksetup"
	"github.com/gw31415/dotfiles/automation/internal/hubhealth"
	"github.com/gw31415/dotfiles/automation/internal/jobfailure"
	"github.com/gw31415/dotfiles/automation/internal/researchdispatch"
	"github.com/gw31415/dotfiles/automation/internal/rexobserve"
	"github.com/gw31415/dotfiles/automation/internal/rexreap"
	"github.com/gw31415/dotfiles/automation/internal/simguard"
	"github.com/gw31415/dotfiles/automation/internal/skillcatalog"
)

func noInput(run func([]string, io.Writer, io.Writer) int) dispatch.Command {
	return func(args []string, _ io.Reader, stdout, stderr io.Writer) int {
		return run(args, stdout, stderr)
	}
}

// revision is set by automation/install.sh (-X main.revision=<commit>).
var revision = "unknown"

func main() {
	os.Exit(dispatch.Run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr, map[string]dispatch.Command{
		"adhoc-index":          adhocindex.Run,
		"awake-hook":           awake.Hook,
		"awake-monitor":        awake.Monitor,
		"claude-settings":      hooksetup.ClaudeSettings,
		"agent-worktree":       noInput(agentworktree.Run),
		"home-audit":           noInput(homeaudit.Run),
		"continuation-check":   continuation.Run,
		"outcome-check":        continuation.RunOutcome,
		"disk-tidy":            disktidy.Run,
		"event-hub-health":     hubhealth.Run,
		"home":                 home.Run,
		"job-failure-hook":     jobfailure.Hook,
		"job-failure-dispatch": jobfailure.Dispatch,
		"research-dispatch":    researchdispatch.Run,
		"rex-observe":          noInput(rexobserve.Run),
		"simlock-guard":        simguard.Hook,
		"skills":               skillcatalog.Run,
		"rex-reap":             noInput(rexreap.Run),
		"version": func(_ []string, _ io.Reader, stdout, _ io.Writer) int {
			fmt.Fprintln(stdout, revision)
			return 0
		},
	}))
}
