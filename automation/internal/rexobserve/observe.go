// Package rexobserve reads advisory metadata, not job truth, for a runner-owned local pane.
package rexobserve

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

const (
	uuid        = `[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}`
	maxResponse = 2 * 1024 * 1024
	maxRecords  = 256
)

var (
	sessionID = regexp.MustCompile("^session:" + uuid + "$")
	blockID   = regexp.MustCompile("^block:" + uuid + "$")
)

type hints struct {
	Source          string `json:"source"`
	Observed        bool   `json:"observed"`
	WorkingReported bool   `json:"working_reported"`
	WaitingReported bool   `json:"waiting_reported"`
}

type executor func(context.Context, string, []string, []string) ([]byte, error)

func Run(args []string, stdout, stderr io.Writer) int {
	return run(args, stdout, stderr, execute)
}

func run(args []string, stdout, stderr io.Writer, query executor) int {
	if len(args) != 2 || !sessionID.MatchString(args[0]) || !blockID.MatchString(args[1]) {
		fmt.Fprintln(stderr, "usage: rex-observe session_id block_id (expected full Rex session and block IDs)")
		return 2
	}
	if err := json.NewEncoder(stdout).Encode(observe(args[0], args[1], query)); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

func observe(session, block string, query executor) hints {
	payload, _ := json.Marshal(struct {
		Block  string   `json:"block_id"`
		Method string   `json:"method"`
		Args   struct{} `json:"args"`
	}{Block: block, Method: "program_status"})
	env := make([]string, 0)
	for _, pair := range os.Environ() {
		if !strings.HasPrefix(pair, "REX_") {
			env = append(env, pair)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	data, err := query(ctx, "/usr/bin/rex", []string{
		"--autostart=false", "--timeout", "2s", "api", "call", "-s", session, "block.method", string(payload),
	}, env)
	if err != nil {
		return summarize(nil)
	}
	return summarize(data)
}

type limitedOutput struct{ buf bytes.Buffer }

func (w *limitedOutput) Write(data []byte) (int, error) {
	if len(data) > maxResponse-w.buf.Len() {
		return 0, errors.New("Rex metadata response exceeds limit")
	}
	return w.buf.Write(data)
}

func execute(ctx context.Context, name string, args, env []string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = env
	var out limitedOutput
	cmd.Stdout = &out
	cmd.WaitDelay = 250 * time.Millisecond
	err := cmd.Run()
	return out.buf.Bytes(), err
}

func summarize(data []byte) hints {
	result := hints{Source: "rex-program-status"}
	if len(data) > maxResponse {
		return result
	}
	var response struct {
		Records []json.RawMessage `json:"records"`
	}
	if json.Unmarshal(data, &response) != nil || len(response.Records) > maxRecords {
		return result
	}
	for _, record := range response.Records {
		var status struct {
			State string `json:"state"`
		}
		if json.Unmarshal(record, &status) != nil {
			continue
		}
		switch status.State {
		case "idle", "working", "blocked", "done", "error":
			result.Observed = true
			result.WorkingReported = result.WorkingReported || status.State == "working"
			result.WaitingReported = result.WaitingReported || status.State == "blocked"
		}
	}
	return result
}
