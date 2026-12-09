package main

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestAwaken(t *testing.T) {
	asleep := errors.New("timeout")
	ctx := context.Background()
	// probes answers in order; the last one repeats.
	run := func(probes []error, wakeErr error) (err error, woke bool) {
		i := 0
		probe := func(context.Context) error {
			e := probes[min(i, len(probes)-1)]
			i++
			return e
		}
		wake := func(context.Context) error { woke = true; return wakeErr }
		return awaken(ctx, probe, wake, time.Millisecond, 50*time.Millisecond), woke
	}
	if err, woke := run([]error{nil}, nil); err != nil || woke {
		t.Fatalf("awake: err=%v woke=%v", err, woke)
	}
	if err, woke := run([]error{asleep, asleep, nil}, nil); err != nil || !woke {
		t.Fatalf("woken: err=%v woke=%v", err, woke)
	}
	if err, _ := run([]error{asleep}, nil); err == nil {
		t.Fatal("never answers: want an error")
	}
	if err, _ := run([]error{asleep, nil}, errors.New("ssh failed")); err == nil {
		t.Fatal("wake command failed: want an error")
	}
	if _, err := parseWake("mac=iwd-homectl:wake-mac"); err != nil {
		t.Fatal(err)
	}
	if _, err := parseWake("mac=iwd-homectl"); err == nil {
		t.Fatal("want an error for a spec without a command")
	}
}
