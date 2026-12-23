package single

import (
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"bridge/internal/ledger"
	"bridge/internal/worker"
)

func TestFirstUseIsNotRecovery(t *testing.T) {
	e, w, r := setup(t)
	e.s = snapshot{Pair: e.s.Pair, Expires: time.Now().Add(time.Minute).UnixMilli(), Paused: true, Epoch: 1}
	e.binding = ""
	first := e.bind(r, func() bool { return true })
	check := func(v *view, want bool) {
		t.Helper()
		if v == nil || v.FirstUse != want || len(w.sent) != 0 {
			t.Fatalf("wrong first-use state, want %t: %+v", want, v)
		}
	}
	check(first.View, true)
	e.detach(first.Binding)
	bound := e.bind(r, func() bool { return true })
	check(bound.View, false)
	r.Binding, r.Epoch, r.Op = bound.Binding, bound.View.Epoch, "resume"
	enabled := e.do(r, false)
	check(enabled.View, false)
	check(e.do(request{Op: "pause", ID: "stop", Epoch: enabled.View.Epoch}, true).View, false)
}

const supplementEvents = resultEvents + " supplement_registered supplement_received supplement_result"

func codeOrder(t *testing.T, capable bool) (*engine, *trace, request) {
	t.Helper()
	e, w, r := withQuestion(t)
	r.Choice = "code"
	w.write = func() {
		w.report.Answer = w.sent[1]
		w.report.Result = &worker.Result{Code: w.report.Code}
		w.report.CanSupplement = capable
	}
	if out := e.do(r, false); out.Error != "" || out.View.Result == nil || out.View.CanSupplement != capable {
		t.Fatalf("missing original result: %+v", out)
	}
	w.write = nil
	r.ID, r.Op, r.Choice, r.Answer = "more", "supplement", "", r.ID
	return e, w, r
}

func nextOrder(r request) request {
	return request{Session: r.Session, Key: r.Key, Binding: r.Binding, Epoch: r.Epoch, Op: "task", ID: "next", Task: r.Task}
}

func TestCodeResultAcceptsSupplement(t *testing.T) {
	e, w, r := codeOrder(t, true)
	original := w.report
	seen := e.s.view().Events
	out := e.do(r, false)
	if out.Error != "" || len(w.sent) != 3 || w.sent[2].Op != "supplement" || w.sent[2].Answer != original.Answer.ID {
		t.Fatalf("same-order supplement unavailable: %s", out.Error)
	}
	checkEvents(t, out.View, resultEvents+" supplement_registered", 0)
	if out.View.Supplement.Received || out.View.CanSupplement || out.View.SupplementResult != nil {
		t.Fatal("registration reported as delivery")
	}
	w.report.Supplement = w.sent[2]
	e.refresh()
	checkEvents(t, e.s.view(), resultEvents+" supplement_registered supplement_received", 0)
	w.report.SupplementResult = &worker.Result{Code: "A3124", Web: 7023, Store: 3932, Difference: 3091}
	e.refresh()
	completed := e.s.view()
	events := checkEvents(t, completed, supplementEvents, 0)
	if !slices.Equal(seen, events[:len(seen)]) || !completed.Supplement.Received || completed.SupplementResult.Difference != 3091 ||
		completed.Answer.Choice != "code" || *completed.Result != *original.Result || completed.Limit != 1 || completed.Round != 1 {
		t.Fatalf("changed original or missing supplement: %+v", completed)
	}
	w.report = original
	e.refresh()
	for _, id := range []string{r.ID, r.Task, r.Answer} {
		v := e.do(request{Op: "lookup", ID: id}, true).View
		if !slices.Equal(v.Events, events) || v.SupplementResult == nil || *v.SupplementResult != *completed.SupplementResult {
			t.Fatal("lost cumulative report")
		}
	}
	if e.do(r, false).Error != "" {
		t.Fatal("original request unavailable")
	}
	r.ID = "more-again"
	next := nextOrder(r)
	next.AfterSupplement = "more"
	if e.do(r, false).Error == "" || e.do(next, false).Error == "" || len(w.sent) != 3 {
		t.Fatal("reissued or exceeded quota")
	}
}

func TestSupplementScope(t *testing.T) {
	old, ow, legacy := codeOrder(t, false)
	if old.do(legacy, false).Error == "" || len(ow.sent) != 2 {
		t.Fatal("upgraded old receiver")
	}
	e, w, r := codeOrder(t, true)
	for _, change := range []func(*request){
		func(b *request) { b.Task = "other" }, func(b *request) { b.Question = "other" },
		func(b *request) { b.Version++ }, func(b *request) { b.Answer = "other" },
		func(b *request) { b.Answer = "" }, func(b *request) { b.Session = "other" },
		func(b *request) { b.Binding = "other" }, func(b *request) { b.Epoch++ },
		func(b *request) { b.Choice = "sources" }, func(b *request) { b.AfterSupplement = "stale" },
		func(b *request) { b.ID = r.Answer }, func(b *request) { b.ID = "resume-1" },
	} {
		bad := r
		change(&bad)
		if e.do(bad, false).Error == "" {
			t.Fatalf("unexpected authorization: %+v", bad)
		}
	}
	if e.do(r, true).Error == "" {
		t.Fatal("local control dispatched")
	}
	stop := e.do(request{Op: "pause", ID: "pause", Epoch: r.Epoch}, true).View
	r.Epoch = stop.Epoch
	if e.do(r, false).Error == "" || len(w.sent) != 2 {
		t.Fatal("supplemented while paused")
	}
	e, w, r = codeOrder(t, true)
	e.s.Expires = time.Now().UnixMilli()
	if e.do(r, false).Error == "" || len(w.sent) != 2 {
		t.Fatal("supplemented after expiry")
	}
	e, w, r = codeOrder(t, true)
	e.s.Report.Problem = agentStopped
	if e.s.view().CanSupplement || e.do(r, false).Error == "" || len(w.sent) != 2 {
		t.Fatal("resurrected interrupted worker")
	}
}

func TestSupplementLostReceiptDoesNotReleaseNextOrder(t *testing.T) {
	e, w, r := codeOrder(t, true)
	e.s.Limit = 2
	w.read = func() (worker.Report, error) { return worker.Report{}, io.EOF }
	w.write = func() {
		var stored snapshot
		raw, err := e.store.Load()
		if err != nil || json.Unmarshal(raw, &stored) != nil || stored.Supplement.Command != w.sent[2] {
			t.Fatal("request not persisted before write")
		}
	}
	e.do(r, false)
	w.read, w.write = nil, nil
	restored, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	b := restored.bind(r, func() bool { return true })
	if !b.View.Paused || b.View.Supplement.Received || b.View.SupplementResult != nil {
		t.Fatal("restart invented receipt")
	}
	r.Binding = b.Binding
	if restored.do(r, false).Error != "" || len(w.sent) != 3 {
		t.Fatal("replayed unknown request")
	}
	resume := request{Session: r.Session, Key: r.Key, Binding: r.Binding, Op: "resume", Epoch: b.View.Epoch, ID: "continue"}
	r.Epoch = restored.do(resume, false).View.Epoch
	next := nextOrder(r)
	next.AfterSupplement = r.ID
	if restored.do(next, false).Error == "" {
		t.Fatal("pending supplement was archived")
	}
	w.report.Supplement = w.sent[2]
	w.report.SupplementResult = &worker.Result{Code: "A3124", Web: 250, Store: 400, Difference: 150}
	restored.refresh()
	if v := restored.s.view(); v.SupplementResult == nil || !v.Supplement.Received || len(w.sent) != 3 {
		t.Fatal("missed original when receipt arrived")
	}
}

func TestRejectConflictingSupplementReports(t *testing.T) {
	e, w, r := codeOrder(t, true)
	e.do(r, false)
	good := w.report
	good.Supplement = w.sent[2]
	good.SupplementResult = &worker.Result{Code: "A3124", Web: 240, Store: 200, Difference: 40}
	if !e.s.accepts(good) {
		t.Fatal("rejected valid report")
	}
	for _, change := range []func(*worker.Report){
		func(p *worker.Report) { p.Supplement.Challenge = "other" },
		func(p *worker.Report) { p.Supplement = worker.Command{} },
		func(p *worker.Report) { p.Supplement.Answer = "other" },
		func(p *worker.Report) { p.Result = nil },
		func(p *worker.Report) { p.CanSupplement = false },
		func(p *worker.Report) {
			p.SupplementResult = &worker.Result{Code: "A0000", Web: 240, Store: 200, Difference: 40}
		},
		func(p *worker.Report) {
			p.SupplementResult = &worker.Result{Code: "A3124", Web: 240, Store: 200, Difference: 41}
		},
		func(p *worker.Report) {
			p.SupplementResult = &worker.Result{Code: "A3124", Web: 1000000, Store: 1, Difference: 999999}
		},
	} {
		bad := good
		change(&bad)
		if e.s.accepts(bad) {
			t.Fatalf("accepted invalid supplemental report %+v", bad)
		}
	}
	w.report = good
	e.refresh()
	good.SupplementResult = &worker.Result{Code: "A3124", Web: 240, Store: 300, Difference: 60}
	if e.s.accepts(good) {
		t.Fatal("overwrote completed supplement")
	}
}

func TestSupplementInterruptedAfterReceipt(t *testing.T) {
	for _, real := range []bool{false, true} {
		e, w, r := codeOrder(t, true)
		e.s.Real = real
		w.write = func() {
			w.report.Supplement = w.sent[2]
			w.report.Problem = "private result write failure"
		}
		out := e.do(r, false)
		if out.View == nil || !out.View.Supplement.Received || !out.View.Paused || out.View.Online ||
			!out.View.ResumeBlocked || out.View.SupplementResult != nil || out.View.Result.Code != "A3124" {
			t.Fatalf("lost receipt or reported success after output failure, real=%t: %+v", real, out.View)
		}
		restored, err := load(e.store, e.connect)
		if err != nil {
			t.Fatal(err)
		}
		v := restored.do(request{Op: "lookup", ID: r.ID}, true).View
		checkEvents(t, v, resultEvents+" supplement_registered supplement_received interrupted", 0)
		if !v.ResumeBlocked || !strings.Contains(v.Reason, "Follow-up") || v.Reason == w.report.Problem ||
			restored.s.Report.Problem == w.report.Problem || len(w.sent) != 3 {
			t.Fatalf("wrong recovery state: %+v", v)
		}
	}
}

func TestSupplementAndNextRecheckAfterDial(t *testing.T) {
	for _, nextWins := range []bool{true, false} {
		e, w, r := codeOrder(t, true)
		e.s.Limit = 2
		next := nextOrder(r)
		slow, fast := next, r
		if nextWins {
			slow, fast = r, next
		}
		dialing, release := make(chan struct{}), make(chan struct{})
		var calls atomic.Int32
		e.connect = func() (worker.Link, error) {
			if calls.Add(1) == 1 {
				close(dialing)
				<-release
			}
			return w, nil
		}
		w.write = func() {
			if nextWins {
				w.report = worker.Report{Task: w.sent[2]}
				return
			}
			w.report.Supplement = w.sent[2]
			w.report.SupplementResult = &worker.Result{Code: "A3124", Web: 3, Store: 4, Difference: 1}
		}
		done := make(chan response, 1)
		go func() { done <- e.do(slow, false) }()
		<-dialing
		out := e.do(fast, false)
		close(release)
		if delayed := <-done; out.Error != "" || delayed.Error == "" || len(w.sent) != 3 || w.sent[2].ID != fast.ID {
			t.Fatalf("competing actions both accepted, next wins=%t", nextWins)
		}
		if !nextWins {
			w.write = func() { w.report = worker.Report{Task: w.sent[3]} }
			next.AfterSupplement = r.ID
			if v := e.do(next, false).View; v == nil || v.Round != 2 || v.Supplement != nil || w.sent[3].AfterSupplement != r.ID {
				t.Fatal("correct successor blocked or contaminated")
			}
			for _, id := range []string{r.ID, r.Task, r.Answer} {
				v := e.do(request{Op: "lookup", ID: id}, true).View
				if !v.History || v.CanSupplement || v.Round != 1 || v.SupplementResult.Difference != 1 {
					t.Fatal("lost archived result")
				}
			}
		}
	}
}

func TestSupplementSnapshotCapacity(t *testing.T) {
	e, w, req := setup(t)
	e.s.Limit = 100
	w.write = func() {
		c := w.sent[len(w.sent)-1]
		switch c.Op {
		case "task":
			w.report = worker.Report{Task: c, Question: strings.Repeat("q", 100), Version: 1, Code: "A0001"}
		case "answer":
			w.report.Answer = c
			w.report.Result = &worker.Result{Code: w.report.Code}
			w.report.CanSupplement = true
		case "supplement":
			w.report.Supplement = c
			w.report.SupplementResult = &worker.Result{Code: w.report.Code, Web: 1, Store: 10, Difference: 9}
		}
	}
	for n := 1; n <= 100; n++ {
		task, answer, extra := fmt.Sprintf("t%099d", n), fmt.Sprintf("a%099d", n), fmt.Sprintf("s%099d", n)
		req.ID = task
		if v := e.do(req, false).View; v == nil || v.Round != n {
			t.Fatal("task failed", n)
		}
		r := req
		r.ID, r.Op, r.Task, r.Question, r.Version, r.Choice, r.AfterSupplement = answer, "answer", task, w.report.Question, 1, "code", ""
		if v := e.do(r, false).View; v == nil || !v.CanSupplement {
			t.Fatal("answer failed", n)
		}
		r.ID, r.Op, r.Answer, r.Choice = extra, "supplement", answer, ""
		if v := e.do(r, false).View; v == nil || v.SupplementResult == nil {
			t.Fatal("supplement failed", n)
		}
		req.Task, req.AfterSupplement = task, extra
	}
	b, err := e.store.Load()
	if err != nil || len(b) > ledger.MaxSnapshotBytes/2 {
		t.Fatalf("insufficient control headroom: %d bytes, %v", len(b), err)
	}
	t.Logf("100 supplemented orders use %d bytes", len(b))
	if v := e.do(request{Op: "pause", ID: "stop", Epoch: req.Epoch}, true).View; v == nil || !v.Paused {
		t.Fatal("cannot pause at capacity")
	}
}
