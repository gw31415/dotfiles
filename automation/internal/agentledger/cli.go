package agentledger

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const maxPacket = 8192
const maxReply = 65536

type rejected string

func (e rejected) Error() string { return string(e) }

type request struct {
	fields                                             map[string]json.RawMessage
	op, job, base, checkpoint, revision, event, result string
	attempt                                            int64
}

var args = map[string][]string{"register": {"job", "base", "checkpoint"}, "list": {}, "claim": {"job"}, "renew": {"job", "attempt"}, "submit": {"job", "attempt", "revision", "checkpoint"}, "verify": {"job", "attempt", "revision", "event", "result"}}
var permits = map[string]map[string]bool{
	"operator": {"register": true, "list": true}, "worker": {"list": true, "claim": true, "renew": true, "submit": true}, "verifier": {"list": true, "verify": true},
}
var (
	key        = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$`)
	job        = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,46}$`)
	checkpoint = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:/@#-]{0,159}$`)
	revision   = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)
)

func decodeRequest(data []byte) (request, error) {
	r := request{fields: map[string]json.RawMessage{}}
	if !utf8.Valid(data) {
		return r, rejected("invalid JSON")
	}
	d := json.NewDecoder(bytes.NewReader(data))
	tok, err := d.Token()
	if err != nil {
		return r, rejected("invalid JSON")
	}
	if tok != json.Delim('{') {
		if json.Valid(data) {
			return r, rejected("invalid request")
		}
		return r, rejected("invalid JSON")
	}
	for d.More() {
		name, err := d.Token()
		if err != nil {
			return r, rejected("invalid JSON")
		}
		field, ok := name.(string)
		if !ok {
			return r, rejected("invalid JSON")
		}
		var v json.RawMessage
		if err := d.Decode(&v); err != nil {
			return r, rejected("invalid JSON")
		}
		if _, dup := r.fields[field]; dup {
			return r, rejected("duplicate fields")
		}
		r.fields[field] = v
	}
	if _, err = d.Token(); err != nil {
		return r, rejected("invalid JSON")
	}
	if _, err = d.Token(); err != io.EOF {
		return r, rejected("invalid JSON")
	}
	if v := r.fields["op"]; len(v) == 0 || v[0] != '"' || json.Unmarshal(v, &r.op) != nil {
		return r, rejected("invalid request")
	}
	return r, nil
}
func (r *request) validate(role string) error {
	if !permits[role][r.op] {
		return rejected("operation not permitted")
	}
	fields := args[r.op]
	if len(r.fields) != len(fields)+1 {
		return rejected("unexpected or missing fields")
	}
	for _, k := range fields {
		if _, ok := r.fields[k]; !ok {
			return rejected("unexpected or missing fields")
		}
	}
	for _, k := range fields {
		raw := r.fields[k]
		if k == "attempt" {
			n, err := strconv.ParseInt(string(raw), 10, 64)
			if err != nil || n < 1 || n > 1<<53 {
				return rejected("invalid attempt")
			}
			r.attempt = n
			continue
		}
		var v string
		if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &v) != nil {
			return rejected("invalid " + k)
		}
		var ok bool
		switch k {
		case "job":
			r.job = v
			ok = job.MatchString(v)
		case "checkpoint":
			r.checkpoint = v
			ok = checkpoint.MatchString(v)
		case "base":
			r.base = v
			ok = revision.MatchString(v)
		case "revision":
			r.revision = v
			ok = revision.MatchString(v)
		case "event":
			r.event = v
			ok = key.MatchString(v)
		case "result":
			r.result = v
			ok = v == "passed" || v == "failed"
		}
		if !ok {
			return rejected("invalid " + k)
		}
	}
	return nil
}

type ids []int

func (a *ids) String() string { return fmt.Sprint([]int(*a)) }
func (a *ids) Set(s string) error {
	n, e := strconv.Atoi(s)
	if e != nil {
		return e
	}
	*a = append(*a, n)
	return nil
}

func intFlag(flags *flag.FlagSet, v *int, name string, value int, usage string) {
	*v = value
	flags.Func(name, usage, func(s string) error {
		n, err := strconv.Atoi(s)
		if err == nil {
			*v = n
		}
		return err
	})
}

type serverArgs struct {
	socket, state      string
	gid, verifier, ttl int
	workers            ids
}

// Run は旧台帳の serve / request を受け付ける。
func Run(argv []string, _ io.Reader, stdout, stderr io.Writer) int {
	if len(argv) == 0 {
		fmt.Fprintln(stderr, "usage: ledger {serve,request}")
		return 2
	}
	if argv[0] == "--help" || argv[0] == "-h" {
		fmt.Fprintln(stdout, "usage: ledger {serve,request}")
		return 0
	}
	flags := flag.NewFlagSet(argv[0], flag.ContinueOnError)
	flags.SetOutput(stderr)
	var a serverArgs
	flags.StringVar(&a.socket, "socket", "", "Unix socket path")
	switch argv[0] {
	case "serve":
		flags.StringVar(&a.state, "state", "", "private state directory")
		intFlag(flags, &a.gid, "socket-gid", -2, "socket group ID")
		intFlag(flags, &a.verifier, "verifier-uid", -1, "verifier user ID")
		intFlag(flags, &a.ttl, "ttl", 120, "lease seconds")
		flags.Var(&a.workers, "worker-uid", "worker user ID (repeatable)")
	case "request":
		// 旧 CLI は JSON の前後どちらに指定されても --socket を受け付ける。
		if len(argv) >= 3 && !strings.HasPrefix(argv[1], "-") {
			argv = append(append([]string{argv[0]}, argv[2:]...), argv[1])
		}
	default:
		fmt.Fprintln(stderr, "unknown ledger action")
		return 2
	}
	if err := flags.Parse(argv[1:]); err == flag.ErrHelp {
		return 0
	} else if err != nil {
		return 2
	}
	failUsage := func() int { fmt.Fprintln(stderr, "missing or unexpected arguments"); return 2 }
	if a.socket == "" {
		return failUsage()
	}
	var err error
	switch argv[0] {
	case "serve":
		set := map[string]bool{}
		flags.Visit(func(f *flag.Flag) { set[f.Name] = true })
		if flags.NArg() != 0 || a.state == "" || !set["socket-gid"] || !set["verifier-uid"] || len(a.workers) == 0 {
			return failUsage()
		}
		err = serve(a)
	case "request":
		if flags.NArg() != 1 {
			return failUsage()
		}
		var code int
		code, err = call(a.socket, flags.Arg(0), stdout)
		if err == nil {
			return code
		}
	}
	if err == errInterrupted {
		return 130
	}
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

var errInterrupted = rejected("interrupted")
