package rexobserve

import (
	"context"
	"errors"
	"io"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	session = "session:01a273fc-ed01-7bf6-9fbe-81c0ac58bf66"
	block   = "block:01a273fc-ed01-7f10-96b7-3c72fdc42a9e"
	unknown = "{\"source\":\"rex-program-status\",\"observed\":false,\"working_reported\":false,\"waiting_reported\":false}\n"
)

func TestFixedQueryAndRedactedOutput(t *testing.T) {
	t.Setenv("REX_SERVER", "ssh://fixture.invalid")
	t.Setenv("REX_BLOCK", block)
	var stdout, stderr strings.Builder
	query := func(ctx context.Context, cmd string, args, env []string) ([]byte, error) {
		want := []string{"--autostart=false", "--timeout", "2s", "api", "call", "-s", session,
			"block.method", `{"block_id":"` + block + `","method":"program_status","args":{}}`}
		if cmd != "/usr/bin/rex" || !slices.Equal(args, want) || slices.ContainsFunc(env, func(v string) bool { return strings.HasPrefix(v, "REX_") }) {
			t.Fatalf("unexpected Rex query: %q %q", cmd, args)
		}
		deadline, ok := ctx.Deadline()
		if !ok || time.Until(deadline) <= 0 || time.Until(deadline) > 3*time.Second {
			t.Fatal("query has no bounded deadline")
		}
		return []byte(`{"records":[{"state":"working","title":"hidden"},{"state":"blocked","msg":"sensitive"},{"state":"done","msg":"not job truth"}],"stdout":"terminal output"}`), nil
	}
	if got := run([]string{session, block}, &stdout, &stderr, query); got != 0 {
		t.Fatalf("status = %d: %s", got, stderr.String())
	}
	want := "{\"source\":\"rex-program-status\",\"observed\":true,\"working_reported\":true,\"waiting_reported\":true}\n"
	if stdout.String() != want {
		t.Fatalf("unexpected output %s", stdout.String())
	}
}

func TestInvalidHandlesDoNotQuery(t *testing.T) {
	for _, args := range [][]string{{"--help", block}, {session, "-S remote"}, {"session:abcd", block}, {session, session}} {
		if got := run(args, io.Discard, io.Discard, func(context.Context, string, []string, []string) ([]byte, error) {
			t.Fatal("query executed for invalid handle")
			return nil, nil
		}); got != 2 {
			t.Errorf("status = %d for %q", got, args)
		}
	}
}

func TestUnavailableOrAmbiguousIsNotJobTruth(t *testing.T) {
	for _, data := range []string{
		"unavailable", "[]", `{"records":null}`, `{"records":[]}`, `{"records":[{"state":[]},{"state":"future"}]}`,
		strings.Repeat("[", 10001), strings.Repeat(" ", maxResponse+1),
		`{"records":[` + strings.Repeat(`{"state":"working"},`, maxRecords) + `{}]}`,
	} {
		var out strings.Builder
		code := run([]string{session, block}, &out, io.Discard, func(context.Context, string, []string, []string) ([]byte, error) {
			return []byte(data), nil
		})
		if code != 0 || out.String() != unknown {
			t.Errorf("unexpected unknown result: %d: %s", code, out.String())
		}
	}
	if got := observe(session, block, func(context.Context, string, []string, []string) ([]byte, error) {
		return []byte(`{"records":[{"state":"working"}]}`), errors.New("failed")
	}); got.Observed {
		t.Fatal("partial output from a failing command must not be trusted")
	}
	if got := summarize([]byte(`{"records":[{"state":"done"},{"state":"error"}]}`)); got != (hints{Source: "rex-program-status", Observed: true}) {
		t.Fatalf("done/error are advisory metadata: %+v", got)
	}
}

func TestMetadataBufferBoundedDuringCopy(t *testing.T) {
	var sink limitedOutput
	// LimitReader (unlike strings.Reader) doesn't provide a WriterTo shortcut.
	_, err := io.Copy(&sink, io.LimitReader(strings.NewReader(strings.Repeat(" ", maxResponse+1)), maxResponse+1))
	if err == nil || sink.buf.Len() > maxResponse {
		t.Fatalf("output bound not enforced: %d bytes, %v", sink.buf.Len(), err)
	}
}
