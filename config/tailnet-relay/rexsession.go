package main

import (
	"errors"
	"regexp"
	"strings"
)

// Keep in sync with automation/internal/rexlabel.Managed. Only session
// names are used by rex-reap. Tab names are local to an existing session.
var sessionName = regexp.MustCompile("^(rei-[a-z0-9]{4}-[a-z0-9]+(-[a-z0-9]+)*|rex-exec-[0-9a-f]{16})$")

func checkSessionName(name string) error {
	if strings.HasPrefix(name, "claude-") || (sessionName.MatchString(name) && (!strings.HasPrefix(name, "rei-") || strings.ContainsAny(name[4:8], "0123456789"))) {
		return nil
	}
	return errors.New("rex: use a managed session label such as rei-1a2b-build or claude-1a2b-build for automatic cleanup, or omit label in rex_exec")
}

func checkNewSession(args []string) error {
	newSession := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch a {
		case "--help", "-h":
			return nil
		case "--":
			if newSession {
				return checkSessionName("")
			}
			return nil
		case "--server", "-S", "--client", "-C", "--timeout", "--color", "--cwd", "-c", "--env", "--window", "--shell":
			i++
			continue
		}
		if strings.HasPrefix(a, "-") {
			continue
		}
		if newSession {
			return checkSessionName(a)
		}
		if a != "new" {
			return nil
		}
		newSession = true
	}
	if newSession {
		return checkSessionName("")
	}
	return nil
}
