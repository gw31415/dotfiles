//go:build linux

package agentledger

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"golang.org/x/sys/unix"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func rolesFor(operator, verifier int, workers ids) (map[int64]string, error) {
	roles := make(map[int64]string)
	add := func(uid int, role string) bool {
		n := int64(uid)
		if n < 0 || n >= 1<<32-1 || roles[n] != "" {
			return false
		}
		roles[n] = role
		return true
	}
	if !add(operator, "operator") || !add(verifier, "verifier") {
		return nil, rejected("worker, operator and verifier require distinct UIDs")
	}
	for _, w := range workers {
		if !add(w, "worker") {
			return nil, rejected("worker, operator and verifier require distinct UIDs")
		}
	}
	return roles, nil
}

func owned(info os.FileInfo, uid int) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == uid
}

func serve(a serverArgs) error {
	uid := os.Geteuid()
	roles, err := rolesFor(uid, a.verifier, a.workers)
	if err != nil {
		return err
	}
	if a.ttl < 1 || a.ttl > 3600 {
		return rejected("lease duration must be between 1 and 3600 seconds")
	}
	if a.gid < -1 || int64(a.gid) >= 1<<32-1 {
		return rejected("invalid socket group ID")
	}
	endpoint, err := ledgerPath(a.socket)
	if err != nil {
		return err
	}
	a.state, err = ledgerPath(a.state)
	if err != nil {
		return err
	}
	if err = os.Mkdir(a.state, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	state, err := os.Lstat(a.state)
	if err != nil {
		return err
	}
	if !state.IsDir() || state.Mode()&(os.ModePerm|os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0700 || !owned(state, uid) {
		return rejected("state must be a private directory owned by the service user")
	}
	ctl, err := os.Lstat(filepath.Dir(endpoint))
	if err != nil {
		return err
	}
	if !ctl.IsDir() || !owned(ctl, uid) || ctl.Mode().Perm()&0022 != 0 {
		return rejected("socket directory must be owned by the service user and not writable by peers")
	}
	fd, err := unix.Open(endpoint+".lock", unix.O_RDWR|unix.O_CREAT|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var lock unix.Stat_t
	if err = unix.Fstat(fd, &lock); err != nil {
		return err
	}
	if lock.Mode&unix.S_IFMT != unix.S_IFREG || int(lock.Uid) != uid || lock.Mode&0077 != 0 {
		return rejected("refusing unsafe socket lock")
	}
	if err = unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return err
	}
	path := filepath.Join(a.state, "jobs.sqlite3")
	if info, e := os.Lstat(path); e == nil {
		if !info.Mode().IsRegular() || !owned(info, uid) {
			return rejected("refusing unsafe ledger database")
		}
	} else if !errors.Is(e, os.ErrNotExist) {
		return e
	}

	db, err := openDB(path)
	if err != nil {
		return err
	}
	defer db.Close()
	if err = removeStale(endpoint, uid); err != nil {
		return err
	}
	listener, err := listen(endpoint, a.gid)
	if err != nil {
		return err
	}
	defer os.Remove(endpoint)
	defer listener.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() { <-ctx.Done(); listener.Close() }()
	l := ledger{db: db, ttl: int64(a.ttl)}
	for {
		peer, err := listener.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return errInterrupted
			}
			return err
		}
		handlePeer(peer, l, roles)
		peer.Close()
	}
}

func listen(endpoint string, gid int) (*net.UnixListener, error) {
	fd, err := unix.Socket(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), "ledger socket")
	defer file.Close()
	if err = unix.Bind(fd, &unix.SockaddrUnix{Name: endpoint}); err != nil {
		return nil, err
	}
	ready := false
	defer func() {
		if !ready {
			os.Remove(endpoint)
		}
	}()
	// 権限を絞るまでは listen しない。
	if err = os.Chown(endpoint, -1, gid); err != nil {
		return nil, err
	}
	if err = os.Chmod(endpoint, 0660); err != nil {
		return nil, err
	}
	if err = unix.Listen(fd, 12); err != nil {
		return nil, err
	}
	l, err := net.FileListener(file)
	if err != nil {
		return nil, err
	}
	u, ok := l.(*net.UnixListener)
	if !ok {
		l.Close()
		return nil, rejected("unexpected listener type")
	}
	u.SetUnlinkOnClose(false)
	ready = true
	return u, nil
}

func ledgerPath(path string) (string, error) {
	// シンボリックリンクを含むパスでは .. の字句的な除去で別の場所を指し得る。
	for _, part := range strings.Split(path, string(filepath.Separator)) {
		if part == ".." {
			return "", rejected("parent components are not supported in ledger paths")
		}
	}
	return filepath.Abs(path)
}

func removeStale(endpoint string, uid int) error {
	info, err := os.Lstat(endpoint)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSocket == 0 || !owned(info, uid) {
		return rejected("refusing to replace foreign socket path")
	}
	p, err := net.DialTimeout("unixpacket", endpoint, time.Second)
	if err == nil {
		p.Close()
		return rejected("socket is already serving")
	}
	if !errors.Is(err, unix.ECONNREFUSED) {
		return err
	}
	return os.Remove(endpoint)
}

func peerUID(p *net.UnixConn) (int64, error) {
	raw, err := p.SyscallConn()
	if err != nil {
		return -1, err
	}
	var cred *unix.Ucred
	var sockErr error
	if err = raw.Control(func(fd uintptr) { cred, sockErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED) }); err != nil {
		return -1, err
	}
	if sockErr != nil {
		return -1, sockErr
	}
	return int64(cred.Uid), nil
}
func handlePeer(p *net.UnixConn, l ledger, roles map[int64]string) {
	p.SetDeadline(time.Now().Add(time.Second))
	ok, err := peerRequest(p, l, roles)
	response := map[string]any{"ok": ok}
	if err != nil {
		message := "try again"
		var veto rejected
		if errors.As(err, &veto) {
			message = string(veto)
		}
		response = map[string]any{"error": message}
	}
	packet, err := json.Marshal(response)
	if err != nil || len(packet) > maxReply {
		packet = []byte(`{"error":"response too large"}`)
	}
	p.SetWriteDeadline(time.Now().Add(time.Second))
	p.Write(packet)
}
func peerRequest(p *net.UnixConn, l ledger, roles map[int64]string) (any, error) {
	uid, err := peerUID(p)
	if err != nil {
		return nil, err
	}
	role := roles[uid]
	if role == "" {
		// 未読のパケットを抱えたまま閉じると権限エラーが接続リセットになる。
		// 未認証の相手は最長 20 ms・1 パケットだけ読み捨て、内容を解析しない。
		p.SetReadDeadline(time.Now().Add(20 * time.Millisecond))
	}
	buf := make([]byte, maxPacket)
	n, _, flags, _, err := p.ReadMsgUnix(buf, nil)
	if role == "" {
		return nil, rejected("peer not permitted")
	}
	if err != nil {
		return nil, err
	}
	if n == 0 || flags&unix.MSG_TRUNC != 0 {
		return nil, rejected("invalid request size")
	}
	r, err := decodeRequest(buf[:n])
	if err != nil {
		return nil, err
	}
	return l.handle(role, uid, r, time.Now().Unix())
}

func call(endpoint, request string, out io.Writer) (int, error) {
	path, err := ledgerPath(endpoint)
	if err != nil {
		return 1, err
	}
	c, err := net.DialTimeout("unixpacket", path, 5*time.Second)
	if err != nil {
		return 1, err
	}
	defer c.Close()
	p, ok := c.(*net.UnixConn)
	if !ok {
		return 1, rejected("unexpected socket type")
	}
	p.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err = p.Write([]byte(request)); err != nil {
		return 1, err
	}
	buf := make([]byte, maxReply)
	n, _, flags, _, err := p.ReadMsgUnix(buf, nil)
	if err != nil {
		return 1, err
	}
	if flags&unix.MSG_TRUNC != 0 {
		return 1, rejected("invalid response size")
	}
	var reply map[string]json.RawMessage
	if err = json.Unmarshal(buf[:n], &reply); err != nil {
		return 1, err
	}
	if _, err = fmt.Fprintln(out, string(buf[:n])); err != nil {
		return 1, err
	}
	if _, fail := reply["error"]; fail {
		return 1, nil
	}
	return 0, nil
}
