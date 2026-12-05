// tailnet-gate: a tailnet node of its own (tsnet) whose only service is an
// SSH entrance to an allow-list of commands, for AI agents on the tailnet.
//
// It is the Pi's agent-gate (allow-listed commands, run without a shell) on a
// node apart from the machine's own: the machine's node keeps its ordinary
// sshd and needs no Tailscale SSH, and callers need no key, because the SSH
// server here (tsnet's ListenSSH) knows each peer's Tailscale identity. It
// runs session channels only: no port forwarding, no subsystems, no PTY.
//
// Who may call: nodes of the same Tailscale login as this node (not tagged
// nodes), unless -allow-login names others. Each command is handed to the
// gate program (default /usr/local/bin/agent-gate) in SSH_ORIGINAL_COMMAND,
// exactly as sshd's ForceCommand does, so the allow-list stays in one place.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	_ "tailscale.com/feature/ssh"
	"tailscale.com/ssh/tailssh"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

func main() {
	log.SetFlags(0)
	hostname := flag.String("hostname", "", "this node's name on the tailnet (default: <machine>-gate)")
	state := flag.String("state", "/var/lib/tailnet-gate", "directory for the node's Tailscale state")
	gate := flag.String("gate", "/usr/local/bin/agent-gate", "program that runs a command from SSH_ORIGINAL_COMMAND (the allow-list)")
	allow := flag.String("allow-login", "", "comma-separated Tailscale login names allowed besides this node's own")
	timeout := flag.Duration("timeout", 0, "longest a command may run (0: until the client leaves; presence watch streams)")
	verbose := flag.Bool("verbose", false, "print tsnet's own logs")
	flag.Parse()
	if *hostname == "" {
		h, _ := os.Hostname()
		*hostname = strings.Split(h, ".")[0] + "-gate"
	}

	ts := &tsnet.Server{Dir: *state, Hostname: *hostname, UserLogf: log.Printf, Logf: func(string, ...any) {}}
	if *verbose {
		ts.Logf = log.Printf
	}
	defer ts.Close()
	st, err := ts.Up(context.Background()) // waits for the first login (auth key or the URL it prints)
	if err != nil {
		log.Fatal(err)
	}
	owner := tailcfg.UserID(0)
	if st.Self != nil {
		owner = st.Self.UserID
	}
	logins := strings.FieldsFunc(*allow, func(r rune) bool { return r == ',' })
	ts.SSHAuthCallback = func(peer tailcfg.NodeView, up tailcfg.UserProfile) bool {
		ok := !peer.IsTagged() && (peer.User() == owner || slices.Contains(logins, up.LoginName))
		if !ok {
			log.Printf("refused %s (%s)", peer.Name(), up.LoginName)
		}
		return ok
	}
	ln, err := ts.ListenSSH(":22")
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("tailnet-gate %s: SSH on %s, gate %s", *hostname, strings.TrimSuffix(st.Self.DNSName, "."), *gate)
	for {
		c, err := ln.Accept()
		if err != nil {
			log.Fatal(err)
		}
		go serve(c, *gate, *timeout)
	}
}

func serve(c io.ReadWriteCloser, gate string, timeout time.Duration) {
	defer c.Close()
	s, ok := c.(*tailssh.Session)
	if !ok {
		return
	}
	who := s.Peer().Name()
	if s.Subsystem() != "" {
		fmt.Fprintf(s.Stderr(), "tailnet-gate: subsystems are not served\n")
		s.Exit(1)
		return
	}
	ctx, cancel := context.WithCancel(s.Context())
	if timeout > 0 {
		ctx, cancel = context.WithTimeout(s.Context(), timeout)
	}
	defer cancel()
	cmd := exec.CommandContext(ctx, gate)
	cmd.Env = append(os.Environ(), "SSH_ORIGINAL_COMMAND="+s.RawCommand())
	cmd.Stdout, cmd.Stderr = s, s.Stderr()
	// stdin は自分で流す。cmd.Stdin に渡すと、コマンドが終わってもクライアントが stdin を閉じるまで
	// Run が返らない (ssh は -n を付けないと閉じないので、接続が残る)。
	stdin, err := cmd.StdinPipe()
	if err == nil {
		go func() { io.Copy(stdin, s); stdin.Close() }()
		err = cmd.Run()
	}
	code := 0
	var ee *exec.ExitError
	switch {
	case errors.As(err, &ee):
		code = ee.ExitCode()
		if code < 0 {
			code = 255
		}
	case err != nil:
		fmt.Fprintf(s.Stderr(), "tailnet-gate: %v\n", err)
		code = 255
	}
	log.Printf("%s: %q exit %d", who, s.RawCommand(), code)
	s.Exit(code)
}
