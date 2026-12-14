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

func TestAwakenBoundsPostWakeProbe(t *testing.T) {
	probes, wakes := 0, 0
	probe := func(ctx context.Context) error {
		probes++
		if probes == 1 {
			return errors.New("asleep")
		}
		<-ctx.Done()
		return ctx.Err()
	}
	wake := func(context.Context) error { wakes++; return nil }
	// Give the parent a separate guard so a regression does not hang the suite.
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	err := awaken(ctx, probe, wake, time.Millisecond, 20*time.Millisecond)
	if err == nil || ctx.Err() != nil || probes != 2 || wakes != 1 {
		t.Fatalf("err=%v parent=%v probes=%d wakes=%d", err, ctx.Err(), probes, wakes)
	}
}

func TestAwakenDoesNotWakeAfterCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	probe := func(context.Context) error { cancel(); return errors.New("connection closed") }
	wake := func(context.Context) error { t.Fatal("unexpected wake"); return nil }
	if err := awaken(ctx, probe, wake, time.Millisecond, time.Second); !errors.Is(err, context.Canceled) {
		t.Fatalf("want context cancellation, got %v", err)
	}
}

func TestWakeReceipt(t *testing.T) {
	for _, tc := range []struct {
		out  string
		want bool
	}{
		{"wake-mac: sent\n[exit 0]\nSSH host key", true},
		{"[exit 0]", false},
		{"not wake-mac: sent\n[exit 0]", false},
		{"wake-mac: sent\n[exit 3]", false},
	} {
		if got := wakeReceipt(tc.out, "wake-mac"); got != tc.want {
			t.Errorf("%q: got %v", tc.out, got)
		}
	}
}
