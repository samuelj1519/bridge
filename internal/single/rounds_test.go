package single

import (
	"encoding/json"
	"fmt"
	"io"
	"testing"

	"bridge/internal/ledger"
	"bridge/internal/worker"
)

func complete(t *testing.T, e *engine, w *trace, r request, n int) request {
	t.Helper()
	w.write = func() {
		c := w.sent[len(w.sent)-1]
		if c.Op == "task" {
			w.report = worker.Report{Task: c, Code: "A3102", Question: fmt.Sprintf("question-%d", n), Version: 1}
		} else {
			w.report.Answer = c
			w.report.Result = &worker.Result{Code: "A3102", Web: 210, Store: 210 + n, Difference: n}
		}
	}
	if out := e.do(r, false); out.Error != "" {
		t.Fatalf("task %d rejected: %s", n, out.Error)
	}
	answer := r
	answer.Op, answer.ID, answer.Task, answer.Question, answer.Version, answer.Choice = "answer", fmt.Sprintf("answer-%d", n), r.ID, w.report.Question, 1, "sources"
	if v := e.do(answer, false); v.View == nil || v.View.Result == nil || v.View.Result.Difference != n {
		t.Fatalf("answer %d: %s", n, v.Error)
	}
	r.Task, r.ID = r.ID, fmt.Sprintf("task-%d", n+1)
	return r
}

func TestBoundedSeries(t *testing.T) {
	e, w, r := setup(t)
	e.s.Limit = 100
	original := r
	for n := 1; n <= 100; n++ {
		r = complete(t, e, w, r, n)
		if n == 1 {
			stale := original
			stale.ID = "same-page-double-click"
			if e.do(stale, false).Error == "" {
				t.Fatal("unseen next round was opened")
			}
		}
	}
	if e.do(r, false).Error == "" || len(w.sent) != 200 {
		t.Fatal("quota exceeded")
	}
	bytes, err := e.store.Load()
	if err != nil || len(bytes) > ledger.MaxSnapshotBytes/2 {
		t.Fatalf("insufficient room for controls: %d", len(bytes))
	}
	t.Logf("100 rounds use %d bytes", len(bytes))
	for _, n := range []int{1, 49, 100} {
		for _, kind := range []string{"task", "answer"} {
			out := e.do(request{Op: "lookup", ID: fmt.Sprintf("%s-%d", kind, n)}, true)
			if out.View == nil || out.View.Round != n || out.View.Result.Difference != n || out.View.History != (n != 100) {
				t.Fatalf("wrong history: %d", n)
			}
		}
	}
	if e.do(original, false).View.Round != 1 || len(w.sent) != 200 || e.s.Report.Result.Difference != 100 {
		t.Fatal("replayed task changed current work")
	}
	original.Op = "pause"
	if e.do(original, false).Error != "Request ID conflict" {
		t.Fatal("history ID reused as control")
	}
	stopped := e.do(request{Op: "pause", ID: "stop", Epoch: r.Epoch}, true)
	if !stopped.View.Paused {
		t.Fatal("stop unavailable")
	}
}

func TestDelayedQueryCannotAffectSuccessor(t *testing.T) {
	for _, failed := range []bool{false, true} {
		e, w, r := setup(t)
		e.s.Limit = 2
		next := complete(t, e, w, r, 1)
		prior := w.report
		reading, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
		slow := &trace{read: func() (worker.Report, error) {
			close(reading)
			<-release
			if failed {
				return worker.Report{}, io.EOF
			}
			return prior, nil
		}}
		e.connect = func() (worker.Link, error) { return slow, nil }
		go func() { e.refresh(); close(done) }()
		<-reading
		e.connect = func() (worker.Link, error) { return w, nil }
		complete(t, e, w, next, 2)
		close(release)
		<-done
		if e.s.Paused || e.s.Report.Result.Difference != 2 || len(w.sent) != 4 {
			t.Fatal("old connection affected next round")
		}
	}
}

func TestUnknownSuccessorSurvivesRestart(t *testing.T) {
	e, w, r := setup(t)
	e.s.Limit = 3
	next := complete(t, e, w, r, 1)
	w.write = nil
	w.read = func() (worker.Report, error) { return worker.Report{}, io.EOF }
	if e.do(next, false).View.Task.Received {
		t.Fatal("assumed received")
	}
	restored, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	w.read = nil
	restored.refresh()
	if restored.s.Report.Task.ID != "" || restored.s.Report.Result != nil || !restored.s.Paused {
		t.Fatal("old worker state filled a new gap")
	}
	if !restored.s.Online || restored.s.Task.Command.ID != next.ID || len(w.sent) != 3 {
		t.Fatal("exact preceding archive did not restore reachability alone")
	}
	if restored.do(request{Op: "lookup", ID: r.ID}, true).View.Result.Difference != 1 {
		t.Fatal("original result unavailable")
	}
	w.report = worker.Report{Task: w.sent[2]}
	restored.refresh()
	if restored.s.Report.Task.ID != next.ID || len(w.sent) != 3 {
		t.Fatal("did not recover exact next item")
	}
}

func TestSuccessorReachabilityRequiresCurrentQuery(t *testing.T) {
	e, w, r := setup(t)
	e.s.Limit = 3
	next := complete(t, e, w, r, 1)
	first := w.report
	next = complete(t, e, w, next, 2)
	prev := w.report
	w.write = nil
	e.alive = func() bool { return e.s.Task.Command.ID != next.ID }
	if e.do(next, false).Error == "" || len(w.sent) != 4 {
		t.Fatal("test requires registration without handoff")
	}
	restored, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	partial, bad := prev, prev
	partial.Result = nil
	bad.Task.Challenge = "wrong"
	for _, report := range []worker.Report{first, partial, bad, {}} {
		w.report = report
		restored.refresh()
		if restored.s.Online || restored.s.Report != (worker.Report{}) {
			t.Fatalf("invalid reachability proof: %+v", report)
		}
	}
	w.report = prev
	w.read = func() (worker.Report, error) {
		if restored.bind(r, func() bool { return true }).Binding == "" {
			t.Fatal("failed to replace query generation")
		}
		return prev, nil
	}
	restored.refresh()
	if restored.s.Online {
		t.Fatal("previous generation made member reachable")
	}
	w.read = nil
	restored.refresh()
	v := restored.do(request{Op: "lookup", ID: next.ID}, true).View
	if !v.Online || v.History || !v.Paused || v.Task.Received || v.Result != nil || len(w.sent) != 4 {
		t.Fatalf("current query did not preserve pending successor: %+v", v)
	}
	checkEvents(t, v, "task_registered", 0)
}

func TestLateConnectErrorDoesNotClaimNewRoundStopped(t *testing.T) {
	e, w, r := setup(t)
	e.s.Limit = 2
	next := complete(t, e, w, r, 1)
	stale := next
	stale.ID = "other-click"
	dialing, release := make(chan struct{}), make(chan struct{})
	done := make(chan response)
	e.connect = func() (worker.Link, error) {
		close(dialing)
		<-release
		return nil, io.EOF
	}
	go func() { done <- e.do(stale, false) }()
	<-dialing
	e.connect = func() (worker.Link, error) { return w, nil }
	complete(t, e, w, next, 2)
	close(release)
	out := <-done
	if out.Error != "Could not verify the original worker. Check the current status." || e.s.Paused || len(w.sent) != 4 {
		t.Fatalf("stale error misreported the active round: %q", out.Error)
	}
}

func TestOldPairStillLimitedToOne(t *testing.T) {
	e, w, r := setup(t)
	next := complete(t, e, w, r, 1)
	b, err := e.store.Load()
	var legacy map[string]json.RawMessage
	if err != nil || json.Unmarshal(b, &legacy) != nil {
		t.Fatal("could not read stored pair")
	}
	for _, field := range []string{"Limit", "Real", "Past"} {
		delete(legacy, field)
	}
	b, err = json.Marshal(legacy)
	if err != nil || e.store.Save(b) != nil {
		t.Fatal("could not install legacy pair")
	}
	old, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	bound := old.bind(r, func() bool { return true })
	v := bound.View
	if v.Limit != 1 || v.Round != 1 || v.Real || !v.Paused || v.Result.Difference != 1 {
		t.Fatal("old pairing changed")
	}
	next.Binding = bound.Binding
	resume := request{Session: r.Session, Key: r.Key, Binding: bound.Binding, Op: "resume", ID: "resume-again", Epoch: v.Epoch}
	next.Epoch = old.do(resume, false).View.Epoch
	if old.do(next, false).Error == "" || len(w.sent) != 2 {
		t.Fatal("old pairing expanded")
	}
}

func TestAgentFailureKeepsReceiptAndBlocksResume(t *testing.T) {
	e, w, r := setup(t)
	e.s.Real, e.s.Limit = true, 3
	w.write = func() {
		w.report = worker.Report{Task: w.sent[0], Problem: "private failure details"}
	}
	out := e.do(r, false)
	if out.View == nil || !out.View.Paused || !out.View.ResumeBlocked || !out.View.Task.Received ||
		out.View.Result != nil || out.View.Reason == w.report.Problem {
		t.Fatalf("failed Agent lost receipt or remained available: %+v", out.View)
	}
	w.report.Problem = ""
	e.refresh()
	restored, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	bound := restored.bind(r, func() bool { return true })
	if !bound.View.ResumeBlocked || bound.View.Online || !bound.View.Task.Received {
		t.Fatal("lost failure after restart")
	}
	r.Binding, r.Epoch, r.ID, r.Op = bound.Binding, bound.View.Epoch, "again", "resume"
	if restored.do(r, false).Error == "" || len(w.sent) != 1 {
		t.Fatal("resumed after Agent failure")
	}
}
