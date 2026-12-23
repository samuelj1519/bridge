package single

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"testing"
	"time"
)

func TestListenerErrorClosesBoundHost(t *testing.T) {
	root, err := os.MkdirTemp("/private/tmp", "bridge-bound-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(root)
	e, _, r := newPair(t, true)
	l, err := listen(root, "listener.sock")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- e.accept(ctx, l, false) }()
	c, err := net.DialTimeout("unix", l.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	r.Op, r.ID = "bind", ""
	var out response
	if c.SetDeadline(time.Now().Add(3*time.Second)) != nil || json.NewEncoder(c).Encode(r) != nil ||
		json.NewDecoder(c).Decode(&out) != nil || out.Binding == "" {
		t.Fatal("host did not bind")
	}
	if err := l.SetDeadline(time.Now()); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, os.ErrDeadlineExceeded) || ctx.Err() != nil || e.binding != "" {
			t.Fatalf("lost listener error, leaked binding or canceled parent: %v", err)
		}
	case <-time.After(time.Second):
		cancel()
		<-done
		t.Fatal("listener blocked waiting for its own bound handler")
	}
}

func TestListenerErrorsSurviveShutdown(t *testing.T) {
	for _, tc := range []struct {
		name          string
		first, second error
		cancelFirst   bool
	}{
		{"normal", nil, nil, true},
		{"second fails", nil, os.ErrDeadlineExceeded, true},
		{"both fail", net.ErrClosed, os.ErrDeadlineExceeded, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if tc.cancelFirst {
				cancel()
			}
			done := make(chan error, 2)
			done <- tc.first
			done <- tc.second
			err := new(engine).supervise(ctx, cancel, done)
			if tc.first == nil && tc.second == nil && err != nil {
				t.Fatal(err)
			}
			for _, want := range []error{tc.first, tc.second} {
				if want != nil && !errors.Is(err, want) {
					t.Fatalf("lost %v during shutdown: %v", want, err)
				}
			}
			if ctx.Err() == nil || len(done) != 0 {
				t.Fatal("did not stop and collect both listeners")
			}
		})
	}
}

func TestListenerExit(t *testing.T) {
	root, err := os.MkdirTemp("/private/tmp", "bridge-stop-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	for _, test := range []struct {
		name     string
		canceled bool
		timeout  bool
	}{
		{"requested", true, false},
		{"unexpected", false, false},
		{"deadline", false, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			l, err := listen(root, "listener.sock")
			if err != nil {
				t.Fatal(err)
			}
			defer l.Close()
			if test.canceled {
				cancel()
			} else if test.timeout {
				if err := l.SetDeadline(time.Now()); err != nil {
					t.Fatal(err)
				}
			} else {
				l.Close()
			}
			err = new(engine).accept(ctx, l, false)
			switch {
			case test.canceled && err != nil:
				t.Fatalf("normal stop: %v", err)
			case test.timeout && !errors.Is(err, os.ErrDeadlineExceeded):
				t.Fatalf("lost timeout: %v", err)
			case !test.canceled && !test.timeout && !errors.Is(err, net.ErrClosed):
				t.Fatalf("lost unexpected close: %v", err)
			}
		})
	}
}
