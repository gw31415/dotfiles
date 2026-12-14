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
	probe := func(ctx context.Context) error { return r.probe(ctx, server) }
	wake := func(ctx context.Context) error {
		res, err := r.sshExec(ctx, args{"host": w.host, "command": w.command, "timeout_seconds": 20.0})
		if err != nil {
			return fmt.Errorf("the wake command on %s failed: %v", w.host, err)
		}
		said := ""
		if len(res) > 0 {
			said, _ = res[0]["text"].(string)
		}
		if !wakeReceipt(said, w.command) {
			return fmt.Errorf("the wake command on %s said: %s", w.host, strings.TrimSpace(said))
		}
		return nil
	}
	if err := awaken(ctx, probe, wake, 2*time.Second, wakeFor); err != nil {
		return fmt.Errorf("%s: %w; nothing was run", server, err)
	}
	return nil
}

// SSH exit zero alone does not prove the wakepi command sent the event.
func wakeReceipt(output, command string) bool {
	exitOK, sent := false, command != "wake-mac"
	for line := range strings.SplitSeq(output, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[exit ") {
			exitOK = line == "[exit 0]"
		}
		sent = sent || line == "wake-mac: sent"
	}
	return exitOK && sent
}

// awaken is ensureAwake's decision, apart from how a server is probed and
// woken: nil means the last probe answered, so the request may go on; any
// other result is an error the request returns instead of running. This is
// the function proof/ models as `handle`.
func awaken(ctx context.Context, probe, wake func(context.Context) error, every, total time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	first := probe(ctx)
	if err := ctx.Err(); err != nil {
		return err
	}
	if first == nil {
		return nil
	}
	if err := wake(ctx); err != nil {
		return fmt.Errorf("did not answer (%v) and %v", first, err)
	}
	retryCtx, cancel := context.WithTimeout(ctx, total)
	defer cancel()
	last := first
	for {
		select {
		case <-retryCtx.Done():
			if err := ctx.Err(); err != nil {
				return err
			}
			return fmt.Errorf("wake sent, but server did not answer within %s (%v)", total, last)
		case <-time.After(every):
			if retryCtx.Err() == nil {
				last = probe(retryCtx)
				if last == nil && retryCtx.Err() == nil {
					return nil
				}
			}
		}
	}
}
