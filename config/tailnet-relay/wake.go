package main

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// 寝ている Mac に来たリクエストを、来たその時に気づく。
// Rex の道具 (rex・rex_exec・rex_file_read・rex_file_write) は、-wake に書いた server へ届ける前に
// 必ず ensureAwake を通る。届かなければ起こす命令を送り、起きるのを待ってから続ける。
// それでも届かなければ、何もせずにエラーを返す (黙って待ったり、途中まで走らせたりしない)。

const (
	probeTimeout = 6 * time.Second
	wakeFor      = 45 * time.Second
)

// waker sends a wake command for one server: an allow-listed command on an
// SSH host (the room's Pi presses a key on the Mac over USB).
type waker struct {
	host, command string
}

// parseWake reads -wake entries of the form server=host:command, comma-separated.
func parseWake(spec string) (map[string]waker, error) {
	out := map[string]waker{}
	for _, e := range strings.FieldsFunc(spec, func(c rune) bool { return c == ',' }) {
		server, rest, ok1 := strings.Cut(e, "=")
		host, command, ok2 := strings.Cut(rest, ":")
		if !ok1 || !ok2 || server == "" || host == "" || command == "" {
			return nil, fmt.Errorf("-wake %q: want server=host:command", e)
		}
		out[server] = waker{host, command}
	}
	return out, nil
}

// probe asks the Rex server who it is, with a short timeout: a sleeping Mac is
// off the tailnet, so the connection hangs instead of failing.
func (r *relay) probe(ctx context.Context, server string) error {
	pctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	code, out, err := r.rexRun(pctx, server, "", "whoami")
	if err == nil && code != 0 {
		err = fmt.Errorf("exit %d: %s", code, strings.TrimSpace(out))
	}
	return err
}

// ensureAwake returns nil only after the Rex server answered. For a server with
// a waker it wakes it first when it does not answer; for any other server it
// does nothing (the call itself reports the failure).
func (r *relay) ensureAwake(ctx context.Context, server string) error {
	w, ok := r.wake[server]
	if !ok {
		return nil
	}
	first := r.probe(ctx, server)
	if first == nil {
		return nil
	}
	res, err := r.sshExec(ctx, args{"host": w.host, "command": w.command, "timeout_seconds": 20.0})
	if err != nil {
		return fmt.Errorf("%s did not answer (%v) and the wake command on %s failed: %v; nothing was run", server, first, w.host, err)
	}
	sent := ""
	if len(res) > 0 {
		sent, _ = res[0]["text"].(string)
	}
	if !strings.Contains(sent, "[exit 0]") {
		return fmt.Errorf("%s did not answer (%v) and the wake command on %s said: %s; nothing was run", server, first, w.host, strings.TrimSpace(sent))
	}
	deadline := time.Now().Add(wakeFor)
	var last error
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
		if last = r.probe(ctx, server); last == nil {
			return nil
		}
	}
	return fmt.Errorf("%s was asleep or offline: the wake command was sent but it did not answer within %s (%v); nothing was run", server, wakeFor, last)
}
