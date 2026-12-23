package single

import (
	"testing"
	"time"

	"bridge/internal/worker"
)

func watch(e *engine, r request) request {
	r.Op, r.ID, r.Epoch, r.AfterSeq = "view", "", 0, e.s.Seq
	return r
}

func TestPendingViewAndIndependentStop(t *testing.T) {
	e, w, r := setup(t)
	read := watch(e, r)
	out := make(chan response, 1)
	go func() { out <- e.do(read, false) }()
	select {
	case <-out:
		t.Fatal("unchanged view returned without waiting")
	case <-time.After(30 * time.Millisecond):
	}
	start := time.Now()
	pause := e.do(request{Op: "pause", ID: "direct", Epoch: r.Epoch}, true)
	after := <-out
	if pause.View == nil || after.View == nil || !after.View.Paused || pause.View.Seq != after.View.Seq ||
		time.Since(start) > 400*time.Millisecond || len(w.sent) != 0 {
		t.Fatal("wait delayed pause or missed its commit")
	}
	start = time.Now()
	if again := e.do(read, false); again.View == nil || !again.View.Paused || time.Since(start) > 400*time.Millisecond {
		t.Fatal("already published change missed")
	}
	read = watch(e, r)
	start = time.Now()
	if v := e.do(read, false); v.View == nil || v.View.Seq != pause.View.Seq ||
		time.Since(start) < 600*time.Millisecond || time.Since(start) > 1500*time.Millisecond {
		t.Fatal("unchanged view did not return within the bounded wait")
	}
}

func TestWaitMustRevalidateBeforeReturning(t *testing.T) {
	for _, cause := range []string{"detach", "expiry", "storage"} {
		t.Run(cause, func(t *testing.T) {
			e, _, r := setup(t)
			if cause == "expiry" {
				e.s.Expires = time.Now().Add(80 * time.Millisecond).UnixMilli()
			}
			read := watch(e, r)
			out := make(chan response, 1)
			go func() { out <- e.do(read, false) }()
			time.Sleep(20 * time.Millisecond)
			switch cause {
			case "detach":
				e.detach(r.Binding)
				e.bind(r, func() bool { return true })
			case "storage":
				e.mu.Lock()
				e.store = brokenStore{e.store}
				e.freeze("stop", false)
				e.mu.Unlock()
			}
			select {
			case v := <-out:
				if v.View != nil || v.Error == "" {
					t.Fatal("wait disclosed a stale snapshot")
				}
			case <-time.After(400 * time.Millisecond):
				t.Fatal("wait failed to wake")
			}
		})
	}
}

func TestWaitCannotDeliverOrDelayLookup(t *testing.T) {
	e, w, r := setup(t)
	read := watch(e, r)
	read.Op, read.ID, read.Epoch = "task", "hidden", r.Epoch
	if e.do(read, false).Error == "" || len(w.sent) != 0 {
		t.Fatal("accepted wait field on task")
	}
	read.Op, read.ID = "view", "resume-1"
	if e.do(read, false).Error == "" {
		t.Fatal("control query turned into a wait")
	}
}

func TestWakeAfterReceiptOnlyForCapableMember(t *testing.T) {
	for _, version := range []string{"live-v1", "rounds-v1"} {
		e, w, r := setup(t)
		e.s.Target.Boot = version + ":3:agent:ID"
		e.wake = make(chan struct{}, 1)
		w.write = func() { w.report.Task = w.sent[0] }
		if !e.do(r, false).View.Task.Received {
			t.Fatal("missing receipt")
		}
		shouldWait := version == "live-v1"
		if (len(e.wake) > 0) != shouldWait {
			t.Fatalf("wrong receipt signal for %s", version)
		}
		if shouldWait {
			<-e.wake
		}
		w.write = nil
		w.report.Code, w.report.Question, w.report.Version = "A2345", "pending", 1
		e.refresh()
		if len(e.wake) != 0 || e.s.Report.Question != "pending" {
			t.Fatal("missed question or kept cycling while waiting for user")
		}
		if shouldWait && (len(w.sent) != 2 || w.sent[1] != (worker.Command{Op: "wait"})) ||
			!shouldWait && len(w.sent) != 1 {
			t.Fatalf("wrong query type for %s", version)
		}
	}
}
