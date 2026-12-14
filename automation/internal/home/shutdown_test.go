package home

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/gw31415/dotfiles/automation/internal/statefile"
)

func TestShutdown(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("HOME_RULES_DRY", "")
	writeHomeFile(t, rulesConfigPath, `{"pi":["true"]}`)
	if err := statefile.WriteJSON(expand(rulesStatePath), rulesState{Phase: "in"}); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{Listen: ln.Addr().String(), Users: map[string]string{"u": "p"}, Region: "家", Watch: []string{"sh", "-c", "exec sleep 60"}, StateFile: "~/presence.json"}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	done := make(chan error, 1)
	go func() { done <- serveOn(ctx, ln, cfg, &presenceState{State: "home"}) }()
	client := http.Client{Timeout: 5 * time.Second}
	stream, err := client.Get("http://u:p@" + cfg.Listen + "/presence/events")
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	// 本文の読み取りが始まってから停止を知らせ、購読が切れたあとで本文を送る。
	conn, err := net.Dial("tcp", cfg.Listen)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	body := `{"_type":"transition","desc":"家","event":"leave"}`
	fmt.Fprintf(conn, "POST /owntracks HTTP/1.1\r\nHost: localhost\r\nAuthorization: Basic dTpw\r\nExpect: 100-continue\r\nContent-Length: %d\r\n\r\n", len(body))
	reader := bufio.NewReader(conn)
	check := func(code int) {
		t.Helper()
		resp, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		eq(t, resp.StatusCode, code)
	}
	check(100)
	stop()
	if _, err := io.ReadAll(stream.Body); err != nil {
		t.Fatal(err)
	}
	fmt.Fprint(conn, body)
	check(200)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("終了しない")
	}
	var ps presenceState
	var rs rulesState
	if err := readJSON(cfg.StateFile, &ps); err != nil {
		t.Fatal(err)
	}
	if err := readJSON(rulesStatePath, &rs); err != nil {
		t.Fatal(err)
	}
	eq(t, ps.State, "away")
	eq(t, rs.Phase, "out")
	eq(t, rs.PendingOff, pendingOff{})
}
