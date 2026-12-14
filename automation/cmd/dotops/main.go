package main

import (
	"io"
	"os"

	"github.com/gw31415/dotfiles/automation/internal/adhocindex"
	"github.com/gw31415/dotfiles/automation/internal/agentledger"
	"github.com/gw31415/dotfiles/automation/internal/agentworktree"
	"github.com/gw31415/dotfiles/automation/internal/awake"
	"github.com/gw31415/dotfiles/automation/internal/continuation"
	"github.com/gw31415/dotfiles/automation/internal/dispatch"
	"github.com/gw31415/dotfiles/automation/internal/homeaudit"
	"github.com/gw31415/dotfiles/automation/internal/hooksetup"
	"github.com/gw31415/dotfiles/automation/internal/jobfailure"
	"github.com/gw31415/dotfiles/automation/internal/researchdispatch"
	"github.com/gw31415/dotfiles/automation/internal/rexobserve"
	"github.com/gw31415/dotfiles/automation/internal/rexreap"
	"github.com/gw31415/dotfiles/automation/internal/skillcatalog"
)

func noInput(run func([]string, io.Writer, io.Writer) int) dispatch.Command {
	return func(args []string, _ io.Reader, stdout, stderr io.Writer) int {
		return run(args, stdout, stderr)
	}
}

func main() {
	os.Exit(dispatch.Run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr, map[string]dispatch.Command{
		"adhoc-index":        adhocindex.Run,
		"agent-ledger":       agentledger.Run,
		"awake-hook":         awake.Hook,
		"awake-monitor":      awake.Monitor,
		"claude-mekiki":      hooksetup.Mekiki,
		"claude-sandbox":     hooksetup.Sandbox,
		"agent-worktree":     noInput(agentworktree.Run),
		"home-audit":         noInput(homeaudit.Run),
		"continuation-check": continuation.Run,
		"outcome-check":      continuation.RunOutcome,
		"job-failure-hook":   jobfailure.Hook,
		"job-failure-intake": noInput(jobfailure.Run),
		"research-dispatch":  researchdispatch.Run,
		"rex-observe":        noInput(rexobserve.Run),
		"skills":             skillcatalog.Run,
		"rex-reap":           noInput(rexreap.Run),
	}))
}
