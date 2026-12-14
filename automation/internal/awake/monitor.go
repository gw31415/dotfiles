// Package awake connects the existing Rex and Claude Code activity signals to the macOS dopa lease.
package awake

import (
	"github.com/gw31415/dotfiles/automation/internal/rexlabel"

	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type dopa struct {
	conn   net.Conn
	reply  chan response
	dead   chan struct{}
	serial int
	sid    string
}
type response struct {
	ID     string
	Result json.RawMessage
	Error  json.RawMessage
}

func (d *dopa) request(ctx context.Context, method string, params any, result any) error {
	d.serial++
	id := fmt.Sprintf("rdm-%d-%d", os.Getpid(), d.serial)
	d.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	e := json.NewEncoder(d.conn).Encode(map[string]any{"id": id, "method": method, "params": params})
	if e != nil {
		return e
	}
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	select {
	case r := <-d.reply:
		if len(r.Error) > 0 && string(r.Error) != "null" {
			return fmt.Errorf("dopa %s rejected", method)
		}
		if r.ID != "" && r.ID != id {
			return errors.New("dopa response ID mismatch")
		}
		if len(r.Result) == 0 {
			return errors.New("missing dopa result")
		}
		if result != nil {
			return json.Unmarshal(r.Result, result)
		}
		return nil
	case <-d.dead:
		return io.ErrUnexpectedEOF
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return context.DeadlineExceeded
	}
}
func acquire(ctx context.Context, path string) (*dopa, error) {
	dial := net.Dialer{Timeout: 10 * time.Second}
	c, e := dial.DialContext(ctx, "unix", path)
	if e != nil {
		return nil, e
	}
	d := &dopa{conn: c, reply: make(chan response, 1), dead: make(chan struct{})}
	go func() {
		defer close(d.dead)
		scan := bufio.NewScanner(c)
		scan.Buffer(make([]byte, 4096), 1<<20)
		for scan.Scan() {
			var r response
			if json.Unmarshal(scan.Bytes(), &r) != nil {
				return
			}
			select {
			case d.reply <- r:
			default:
				return
			}
		}
	}()
	e = d.request(ctx, "hello", map[string]any{"apiVersion": 1, "client": map[string]string{"name": "rex-dopa-monitor", "version": "0.6.0"}}, nil)
	if e == nil {
		var r struct {
			SessionID string `json:"sessionId"`
		}
		e = d.request(ctx, "session.acquire", map[string]any{"options": map[string]bool{"keepDisplayOn": false}}, &r)
		d.sid = r.SessionID
		if e == nil && d.sid == "" {
			e = errors.New("missing dopa session ID")
		}
	}
	if e != nil {
		c.Close()
		return nil, e
	}
	return d, nil
}
func (d *dopa) release(ctx context.Context) {
	if d.sid != "" {
		d.request(ctx, "session.release", map[string]string{"sessionId": d.sid}, nil)
	}
	d.conn.Close()
}

type rex struct{ path string }

func (r rex) api(ctx context.Context, session, method string, payload any, out any) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	a := []string{"api", "call"}
	if session != "" {
		a = append(a, "-s", session)
	}
	b, e := json.Marshal(payload)
	if e != nil {
		return e
	}
	raw, e := exec.CommandContext(ctx, r.path, append(a, method, string(b))...).Output()
	if e != nil {
		return fmt.Errorf("%s: %w", method, e)
	}
	return json.Unmarshal(raw, out)
}

type statusKey struct{ session, block, id string }
type session struct {
	ID    string `json:"session_id"`
	Label string
}
type record struct{ ID, State string }
type rexEvent struct {
	Type    string
	Payload json.RawMessage
}
type workState struct {
	status               map[statusKey]string
	remote               map[string]bool
	lastRemote, lastWork time.Time
	procs                map[int]string
	cc                   map[string]bool
}

func remoteLabel(s string) bool {
	return rexlabel.Managed(s) || strings.HasPrefix(s, "mcp-")
}
func (s *workState) reconcile(ctx context.Context, r rex) error {
	remote := map[string]bool{}
	status := map[statusKey]string{}
	var sessions struct{ Sessions []session }
	empty := struct{}{}
	if e := r.api(ctx, "", "session.list", empty, &sessions); e != nil {
		return e
	}
	for _, ses := range sessions.Sessions {
		if remoteLabel(ses.Label) {
			remote[ses.ID] = true
		}
		var bs struct {
			Blocks []struct {
				ID string `json:"block_id"`
			}
		}
		if r.api(ctx, ses.ID, "session.list_blocks", empty, &bs) != nil {
			continue
		}
		for _, b := range bs.Blocks {
			var rs struct{ Records []record }
			if r.api(ctx, ses.ID, "block.method", map[string]any{"block_id": b.ID, "method": "program_status", "args": empty}, &rs) != nil {
				continue
			}
			for _, it := range rs.Records {
				status[statusKey{ses.ID, b.ID, it.ID}] = it.State
			}
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	s.status, s.remote = status, remote
	return nil
}
func (s *workState) event(e rexEvent) {
	var p struct {
		Session session
		ID      string `json:"session_id"`
		Event   rexEvent
	}
	if json.Unmarshal(e.Payload, &p) != nil {
		return
	}
	drop := func(b string) {
		for k := range s.status {
			if k.session == p.ID && (b == "" || k.block == b) {
				delete(s.status, k)
			}
		}
	}
	switch e.Type {
	case "session_created":
		if p.Session.ID != "" && remoteLabel(p.Session.Label) {
			s.remote[p.Session.ID] = true
		}
	case "session_destroyed":
		if p.ID != "" {
			delete(s.remote, p.ID)
			drop("")
		}
	case "session_event":
		var block struct {
			ID      string `json:"block_id"`
			Name    string
			Payload struct {
				ID     string
				IDs    []string
				Record record
			}
		}
		if p.ID == "" || json.Unmarshal(p.Event.Payload, &block) != nil || block.ID == "" {
			return
		}
		if p.Event.Type == "block_closed" {
			drop(block.ID)
			return
		}
		if p.Event.Type != "block_event" {
			return
		}
		switch block.Name {
		case "program_status_changed":
			s.status[statusKey{p.ID, block.ID, block.Payload.ID}] = block.Payload.Record.State
		case "program_status_removed":
			for _, id := range block.Payload.IDs {
				delete(s.status, statusKey{p.ID, block.ID, id})
			}
		case "child_exited":
			drop(block.ID)
		}
	}
}
func (s *workState) want(now time.Time) ([]string, bool) {
	active := false
	ids := map[string]bool{}
	for k, v := range s.status {
		if v == "working" {
			active = true
			if safeID(k.id) {
				ids[k.id] = true
			}
		}
	}
	for id := range s.cc {
		ids["cc-"+id] = true
	}
	if len(s.remote) > 0 {
		s.lastRemote = now
	}
	if active || len(s.procs) > 0 || len(s.cc) > 0 {
		s.lastWork = now
	}
	out := make([]string, 0, len(ids))
	for id := range ids {
		out = append(out, id)
	}
	sort.Strings(out)
	return out, active || len(s.remote) > 0 || now.Sub(s.lastRemote) < 300*time.Second || now.Sub(s.lastWork) < 60*time.Second
}
func writeAck(cache string, ids []string) error {
	return atomic(filepath.Join(cache, "working"), []byte("pid "+strconv.Itoa(os.Getpid())+"\n"+func() string {
		if len(ids) == 0 {
			return ""
		}
		return strings.Join(ids, "\n") + "\n"
	}()))
}
func summarize(set map[string]bool, limit int) []string {
	var s []string
	for v := range set {
		s = append(s, v)
	}
	sort.Strings(s)
	return s[:min(len(s), limit)]
}
func sameWork(a, b map[int]string) bool {
	if len(a) != len(b) {
		return false
	}
	for p, v := range a {
		if b[p] != v {
			return false
		}
	}
	return true
}
func sameSessions(a, b map[string]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for p := range a {
		if !b[p] {
			return false
		}
	}
	return true
}
func Monitor(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	if len(args) != 0 {
		return 2
	}
	if runtime.GOOS != "darwin" {
		fmt.Fprintln(stderr, "awake-monitor requires macOS")
		return 2
	}
	h, cache, e := homePaths()
	if e != nil {
		fmt.Fprintln(stderr, e)
		return 1
	}
	r := rex{filepath.Join(h, "Library", "Application Support", "com.superlogical.rex", "RexServer", "Versions", "Current", "Rex Server.app", "Contents", "MacOS", "rex")}
	sock := os.Getenv("DOPA_SOCK")
	if sock == "" {
		sock = "/var/run/dopa/control.sock"
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	log := func(a ...any) {
		f, e := os.OpenFile(filepath.Join(h, "Library", "Logs", "rex-dopa-monitor.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
		if e != nil {
			fmt.Fprintln(stdout, a...)
			return
		}
		defer f.Close()
		fmt.Fprint(f, time.Now().Format(time.DateTime), " ")
		fmt.Fprintln(f, a...)
	}
	if e = monitor(ctx, r, cache, sock, log); e != nil {
		fmt.Fprintln(stderr, e)
		return 1
	}
	return 0
}
func monitor(parent context.Context, r rex, cache, sock string, log func(...any)) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	if e := os.MkdirAll(cache, 0700); e != nil {
		return e
	}
	lock, e := os.OpenFile(filepath.Join(cache, "monitor.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return e
	}
	defer lock.Close()
	if e = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); e != nil {
		return fmt.Errorf("monitor already running: %w", e)
	}
	if e = writeAck(cache, nil); e != nil {
		return e
	}
	var d *dopa
	var dead <-chan struct{}
	defer func() {
		if e := writeAck(cache, nil); e != nil {
			log("clear ACK:", e)
		}
		if d != nil {
			cleanup, stop := context.WithTimeout(context.Background(), time.Second)
			defer stop()
			d.release(cleanup)
		}
	}()
	cmd := exec.CommandContext(ctx, r.path, "events", "--all", "--json")
	pipe, e := cmd.StdoutPipe()
	if e != nil {
		return e
	}
	if e = cmd.Start(); e != nil {
		return e
	}
	defer func() { cancel(); cmd.Wait() }()
	events := make(chan rexEvent)
	go func() {
		defer close(events)
		s := bufio.NewScanner(pipe)
		s.Buffer(make([]byte, 16384), 4<<20)
		for s.Scan() {
			var evt rexEvent
			if json.Unmarshal(s.Bytes(), &evt) != nil {
				continue
			}
			select {
			case events <- evt:
			case <-ctx.Done():
				return
			}
		}
	}()
	state := workState{status: map[statusKey]string{}, remote: map[string]bool{}}
	if e = state.reconcile(ctx, r); e != nil {
		return e
	}
	scanned := make(chan scanResult, 1)
	go scanLoop(ctx, cache, scanned, log)
	refresh := time.NewTicker(120 * time.Second)
	defer refresh.Stop()
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	var previous string
	var fresh bool
	type reconciliation struct {
		snapshot workState
		err      error
	}
	var pending <-chan reconciliation
	var replay []rexEvent
	var overflow bool
	nextAttempt := time.Time{}
	for {
		if d != nil {
			select {
			case <-dead:
				if e = writeAck(cache, nil); e != nil {
					return e
				}
				previous = ""
				d.conn.Close()
				d = nil
				dead = nil
			default:
			}
		}
		now := time.Now()
		ids, want := state.want(now)
		if !want && d != nil {
			if e = writeAck(cache, nil); e != nil {
				return e
			}
			previous = ""
			d.release(ctx)
			d = nil
			dead = nil
			log("idle: released dopa session")
		}
		if want && d == nil && !now.Before(nextAttempt) {
			d, e = acquire(ctx, sock)
			if e != nil {
				log("acquire failed:", e)
				nextAttempt = time.Now().Add(2 * time.Second)
			} else {
				dead = d.dead
				log("working: acquired dopa session")
			}
		}
		if d != nil {
			select {
			case <-dead:
				d.conn.Close()
				d = nil
				dead = nil
			default:
			}
		}
		if d == nil {
			ids = nil
		}
		key := strings.Join(ids, "\n")
		if key != previous || fresh && d != nil && len(ids) > 0 {
			if e = writeAck(cache, ids); e != nil {
				return e
			}
			previous = key
		}
		fresh = false
		select {
		case <-ctx.Done():
			return nil
		case <-dead:
		case ev, ok := <-events:
			if !ok {
				return errors.New("rex events ended; exiting")
			}
			state.event(ev)
			if pending != nil && !overflow {
				if len(replay) < 4096 {
					replay = append(replay, ev)
				} else {
					overflow = true
				}
			}
		case x := <-scanned:
			if !sameWork(state.procs, x.procs) || !sameSessions(state.cc, x.cc) {
				reasons := map[string]bool{}
				for _, why := range x.procs {
					reasons[why] = true
				}
				log("work:", summarize(reasons, 8), "claude sessions:", len(x.cc))
			}
			state.procs, state.cc = x.procs, x.cc
			fresh = true
		case <-refresh.C:
			if pending == nil {
				done := make(chan reconciliation, 1)
				pending = done
				replay = nil
				overflow = false
				go func() {
					var snapshot workState
					err := snapshot.reconcile(ctx, r)
					done <- reconciliation{snapshot, err}
				}()
			}
		case result := <-pending:
			// 一覧取得でイベント処理や ACK の失効を止めず、取得中に届いた差分を同じ順に適用する。
			if result.err != nil {
				log("reconcile failed:", result.err)
			} else if !overflow {
				for _, ev := range replay {
					result.snapshot.event(ev)
				}
				state.status, state.remote = result.snapshot.status, result.snapshot.remote
			} else {
				log("reconcile discarded: Rex event buffer overflow")
			}
			replay = nil
			pending = nil
		case <-tick.C:
		}
	}
}
