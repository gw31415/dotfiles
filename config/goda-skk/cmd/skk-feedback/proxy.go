package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	p "github.com/gw31415/neoskkd/protocol"
)

// 順位を変えるときだけ応答を作り直し、将来追加される項目もそのまま通す。
func promote(data []byte, i int) []byte {
	var obj map[string]json.RawMessage
	var cs []json.RawMessage
	if json.Unmarshal(data, &obj) != nil || json.Unmarshal(obj["candidates"], &cs) != nil || i >= len(cs) {
		return data
	}
	chosen := cs[i]
	copy(cs[1:i+1], cs[:i])
	cs[0] = chosen
	obj["candidates"], _ = json.Marshal(cs)
	obj["sure"] = json.RawMessage("false")
	out, err := json.Marshal(obj)
	if err != nil {
		return data
	}
	return append(out, '\n')
}

func (f *feedback) serve(id uint64, client net.Conn, upstream string) {
	defer client.Close()
	defer func() { f.Lock(); f.retire(id, time.Now()); f.Unlock() }()
	scanner := bufio.NewScanner(client)
	scanner.Buffer(make([]byte, 8192), 1<<20+2)
	var server net.Conn
	var reader *bufio.Reader
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var q p.Request
		ok := json.Unmarshal(line, &q) == nil
		if ok && strings.HasPrefix(q.Op, "feedback.") {
			if json.NewEncoder(client).Encode(f.control(q.Op)) != nil {
				return
			}
			continue
		}
		if server == nil {
			// 初回起動で辞書を読んでいる間の短い競合を吸収する。まだ要求は送っていない。
			c, err := net.DialTimeout("unix", upstream, time.Second)
			for i := 0; i < 20 && (errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED)); i++ {
				time.Sleep(10 * time.Millisecond)
				c, err = net.DialTimeout("unix", upstream, time.Second)
			}
			if err != nil {
				return
			}
			server = c
			defer server.Close()
			reader = bufio.NewReader(server)
		}
		// learn は再送しない。失敗時の接続の張り直しはクライアント側に任せる。
		if _, err := server.Write(append(line[:len(line):len(line)], '\n')); err != nil {
			return
		}
		reply, err := reader.ReadBytes('\n')
		if err != nil {
			return
		}
		if ok {
			var r p.Response
			if q.Op == p.OpLookup || q.Op == p.OpLearn || q.Op == p.OpPurge || q.Op == p.OpRegister || q.Op == p.OpComplete || q.NoUser {
				if json.Unmarshal(reply, &r) == nil {
					if i := f.observe(id, q, r, time.Now()); i > 0 {
						reply = promote(reply, i)
					}
				}
			}
		}
		if _, err = client.Write(reply); err != nil {
			return
		}
	}
}

func listen(path string) (net.Listener, error) {
	if st, err := os.Lstat(path); err == nil {
		if st.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("ソケット以外は置き換えません")
		}
		c, e := net.DialTimeout("unix", path, time.Second)
		if e == nil {
			c.Close()
			return nil, errors.New("既に起動しています")
		}
		if !errors.Is(e, syscall.ECONNREFUSED) {
			return nil, e
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

func run(dir string, args []string) error {
	public := filepath.Join(dir, "neoskkd.sock")
	backend := filepath.Join(dir, "engine.sock")
	l, err := listen(public)
	if err != nil {
		return err
	}
	defer l.Close()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	f := openFeedback(filepath.Join(dir, "feedback.json"))
	if f.broken {
		log.Print("選び直し履歴を読み込めないため順位補正を停止しました")
	}
	go f.watch(ctx, dir)
	cmd := exec.Command(args[0], append([]string{"--socket", backend}, args[1:]...)...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	go func() {
		for id := uint64(1); ; id++ {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go f.serve(id, c, backend)
		}
	}()
	tick := time.NewTicker(window)
	defer tick.Stop()
	for {
		select {
		case err := <-done:
			return err
		case now := <-tick.C:
			f.Lock()
			f.expire(now)
			f.Unlock()
		case <-ctx.Done():
			l.Close()
			cmd.Process.Signal(syscall.SIGTERM)
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				cmd.Process.Kill()
				<-done
			}
			return nil
		}
	}
}

func main() {
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatal(err)
	}
	dir := filepath.Join(home, ".local/state/neoskkd")
	args := os.Args[1:]
	if len(args) >= 2 && args[0] == "run" {
		if err := run(dir, args[1:]); err != nil {
			log.Fatal(err)
		}
		return
	}
	action := "status"
	if len(args) == 1 {
		action = args[0]
	}
	if len(args) > 1 {
		log.Fatal("使い方: mise run skk-feedback [status|list|replay|pause|resume|clear|examples-on|examples-off]")
	}
	if err := command(dir, action, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
