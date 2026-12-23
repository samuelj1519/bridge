package single

import (
	"bytes"
	"encoding/json"
	"io"
	"path/filepath"
	"testing"
	"time"

	"bridge/internal/ledger"
	"bridge/internal/worker"
)

func newPair(t *testing.T, prompt bool) (*engine, *trace, request) {
	t.Helper()
	db, err := ledger.Open(filepath.Join(t.TempDir(), "state"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	w := &trace{}
	initial := &engine{store: db}
	s := snapshot{Pair: pair{Session: "chat", Key: "private"}, Expires: time.Now().Add(time.Minute).UnixMilli(),
		Epoch: 1, Limit: 2, Paused: true, Prompt: prompt}
	if !initial.save(s) {
		t.Fatal("cannot save new pairing")
	}
	e, err := load(db, func() (worker.Link, error) { return w, nil })
	if err != nil {
		t.Fatal(err)
	}
	r := request{Op: "start", Session: s.Pair.Session, Key: s.Pair.Key, ID: "first"}
	return e, w, r
}

func paired(t *testing.T, prompt bool) (*engine, *trace, request) {
	t.Helper()
	e, w, r := newPair(t, prompt)
	b := e.bind(r, func() bool { return true })
	if b.View == nil || !b.View.FirstUse || b.View.Online || !b.View.Paused || b.View.Task != nil || b.View.Prompt != prompt {
		t.Fatalf("wrong initial state: %+v", b.View)
	}
	r.Epoch, r.Binding = b.View.Epoch, b.Binding
	return e, w, r
}

func TestPromptRestartBeforeFirstBind(t *testing.T) {
	e, w, r := newPair(t, true)
	restored, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	b := restored.bind(r, func() bool { return true })
	restored.refresh()
	r.Binding, r.Epoch = b.Binding, b.View.Epoch
	if b.View.FirstUse || b.View.Epoch <= 1 || restored.do(r, false).Error == "" || len(w.sent) != 0 {
		t.Fatal("first binding concealed service restart")
	}
}

func TestPromptLocalPauseBeforeFirstBind(t *testing.T) {
	e, w, r := newPair(t, true)
	status := e.do(request{Op: "view"}, true).View
	if status == nil || status.Generation != 0 || status.FirstUse || !status.Paused {
		t.Fatal("unbound status exposed first dispatch")
	}
	stop := request{Op: "pause", ID: "local-stop", Epoch: status.Epoch}
	out := e.do(stop, true)
	if out.Control == nil || out.Control.Generation != 0 || out.View == nil || !out.View.Paused || out.View.Epoch <= stop.Epoch {
		t.Fatalf("local stop did not close the initial term: %+v", out)
	}
	b := e.bind(r, func() bool { return true })
	if b.View == nil || b.View.FirstUse || !b.View.Paused || b.View.Epoch != out.View.Epoch {
		t.Fatal("first bind ignored a local stop")
	}
	e.refresh()
	r.Binding, r.Epoch = b.Binding, b.View.Epoch
	if e.do(r, false).Error == "" {
		t.Fatal("first order started after local stop")
	}
	r.Op, r.ID = "resume", "enable"
	resumed := e.do(r, false)
	if resumed.View == nil || resumed.View.Paused || resumed.View.Task != nil || len(w.sent) != 0 {
		t.Fatal("explicit resume must only enable")
	}
}

func firstOrder(t *testing.T) (*engine, *trace, request) {
	t.Helper()
	e, w, r := paired(t, true)
	e.refresh()
	return e, w, r
}

func TestPromptRequiresSupportAndReachability(t *testing.T) {
	for _, prompt := range []bool{false, true} {
		e, w, r := paired(t, prompt)
		e.offline(e.s.origin(), "unreachable")
		if e.do(r, false).Error == "" {
			t.Fatal("dispatched before first reachability check")
		}
		e.refresh()
		wire, err := json.Marshal(e.s.view())
		if err != nil || bytes.Contains(wire, []byte(`"prompt":true`)) != prompt || !e.s.firstUse() || !e.s.Online {
			t.Fatalf("incorrect capability after connecting: %s", wire)
		}
		resume := r
		resume.Op, resume.ID = "resume", "enable"
		if !prompt {
			if e.do(r, false).Error == "" || e.do(resume, false).Error != "" || len(w.sent) != 0 {
				t.Fatal("old pairing lost the two-step flow")
			}
		} else if e.do(resume, false).Error == "" || e.do(r, false).Error != "" || len(w.sent) != 1 {
			t.Fatal("new pairing did not require a single explicit start")
		}
	}
}

func TestPromptFirstOffline(t *testing.T) {
	for _, cause := range []string{"dial", "read", "mismatch"} {
		t.Run(cause, func(t *testing.T) {
			e, w, r := paired(t, true)
			query := request{Op: "view", Session: r.Session, Key: r.Key, Binding: r.Binding}
			check := func(offline, online bool) int {
				t.Helper()
				v := e.do(query, false).View
				data, err := json.Marshal(v)
				if err != nil || v == nil || !v.FirstUse || v.Epoch != r.Epoch || !v.Paused ||
					v.Online != online || bytes.Contains(data, []byte(`"firstOffline":true`)) != offline {
					t.Fatalf("incorrect first connection state: %s", data)
				}
				return v.Seq
			}
			begin := check(false, false)
			connect := e.connect
			switch cause {
			case "dial":
				e.connect = func() (worker.Link, error) { return nil, io.EOF }
			case "read":
				w.read = func() (worker.Report, error) { return worker.Report{}, io.EOF }
			case "mismatch":
				w.report.Task.ID = "other"
			}
			for range 2 {
				e.refresh()
				if check(true, false) != begin+1 || e.do(r, false).Error == "" || len(w.sent) != 0 {
					t.Fatal("failure repeated or authorized dispatch")
				}
			}
			e.connect, w.read, w.report = connect, nil, worker.Report{}
			e.refresh()
			check(false, true)
			if e.do(r, false).Error != "" || len(w.sent) != 1 {
				t.Fatal("first explicit dispatch unavailable after recovery")
			}
		})
	}
}

func TestPromptScope(t *testing.T) {
	e, w, r := firstOrder(t)
	for _, change := range []func(*request){
		func(p *request) { p.Key = "other" }, func(p *request) { p.Session = "neighbor" },
		func(p *request) { p.Binding = "lost" }, func(p *request) { p.Epoch++ },
		func(p *request) { p.Task = "other" }, func(p *request) { p.Question = "q1" },
		func(p *request) { p.AfterSupplement = "more" }, func(p *request) { p.Op = "task" },
	} {
		bad := r
		change(&bad)
		if out := e.do(bad, false); out.Error == "" || out.View != nil {
			t.Fatal("accepted invalid start")
		}
	}
	if e.do(r, true).Error == "" || len(w.sent) != 0 || !e.s.firstUse() {
		t.Fatal("dispatch escaped host scope")
	}
}

func TestPromptSingleStart(t *testing.T) {
	e, w, r := firstOrder(t)
	before := e.s.Seq
	w.write = func() {
		var saved snapshot
		raw, err := e.store.Load()
		if err != nil || json.Unmarshal(raw, &saved) != nil || saved.Seq != before+1 || saved.Paused ||
			!saved.Task.Start || saved.Task.Command != w.sent[0] || len(saved.Controls) != 0 {
			t.Fatal("start was not committed once before dispatch")
		}
		w.report.Task = w.sent[0]
	}
	out := e.do(r, false)
	if out.Error != "" || out.View == nil || out.View.Paused || out.View.Task == nil || !out.View.Task.Received {
		t.Fatalf("single action failed to dispatch first order: %+v", out)
	}
	if out.View.Epoch != r.Epoch || out.View.FirstUse || out.Control != nil || len(w.sent) != 1 ||
		w.sent[0].Op != "task" || w.sent[0].ID != r.ID || w.sent[0].Challenge == "" {
		t.Fatalf("wrong dispatch: %+v %+v", out, w.sent)
	}
	if again := e.do(r, false); again.View == nil || again.View.Seq != out.View.Seq || len(w.sent) != 1 {
		t.Fatal("same request changed state")
	}
	retry := r
	retry.Op = "task"
	if e.do(retry, false).Error != "Request ID conflict" {
		t.Fatal("accepted a different intent with the same ID")
	}
	retry.Op, retry.ID = "start", "new"
	if e.do(retry, false).Error == "" || len(w.sent) != 1 {
		t.Fatal("repeated first dispatch")
	}
}

func TestPromptRacingStarts(t *testing.T) {
	for _, sameID := range []bool{true, false} {
		e, w, r := firstOrder(t)
		other := r
		if !sameID {
			other.ID = "other"
		}
		dial := e.connect
		e.connect = func() (worker.Link, error) {
			e.connect = dial
			if out := e.do(other, false); out.Error != "" {
				t.Fatal("competing first order failed")
			}
			return w, nil
		}
		out := e.do(r, false)
		if (out.Error == "") != sameID || len(w.sent) != 1 || w.sent[0].ID != other.ID {
			t.Fatal("competing first orders did not resolve to a single dispatch")
		}
	}
}

func TestPromptPauseBeforeFirstDelivery(t *testing.T) {
	e, w, r := firstOrder(t)
	var out response
	e.connect = func() (worker.Link, error) {
		out = e.do(request{Op: "pause", ID: "halt", Epoch: r.Epoch}, true)
		return w, nil
	}
	start := e.do(r, false)
	if out.Error != "" || out.View == nil || !out.View.Paused || out.View.FirstUse || out.View.Epoch <= r.Epoch {
		t.Fatalf("missing pause barrier: %+v", out)
	}
	if start.Error == "" || e.do(r, false).Error == "" || len(w.sent) != 0 {
		t.Fatal("started after a confirmed stop")
	}
}

func TestPromptPauseBeforeReceipt(t *testing.T) {
	e, w, r := firstOrder(t)
	stop := r
	stop.Op, stop.ID = "pause", "stop"
	w.read = func() (worker.Report, error) {
		out := e.do(stop, false)
		if out.View == nil || !out.View.Paused || out.View.Task.Received {
			t.Fatal("could not stop first order before receipt")
		}
		return worker.Report{Task: w.sent[0]}, nil
	}
	out := e.do(r, false)
	if out.View == nil || !out.View.Paused || !out.View.Task.Received || len(w.sent) != 1 {
		t.Fatal("pause lost the original receipt")
	}
}

func TestPromptAgentStoppedDuringCheck(t *testing.T) {
	e, w, r := firstOrder(t)
	e.s.Real = true
	e.connect = func() (worker.Link, error) {
		w.report.Problem = "agent stopped"
		e.receive(w, e.s.origin(), "query")
		return w, nil
	}
	if out := e.do(r, false); out.Error == "" || len(w.sent) != 0 {
		t.Fatal("order sent after worker stopped")
	}
	v := e.s.view()
	if !v.Paused || !v.ResumeBlocked || v.FirstUse || v.Epoch <= r.Epoch {
		t.Fatal("unknown start cannot be resolved after worker failure")
	}
}

func TestPromptTermClosed(t *testing.T) {
	for _, reason := range []string{"restart", "rebind", "detach", "offline"} {
		t.Run(reason, func(t *testing.T) {
			e, w, r := firstOrder(t)
			switch reason {
			case "restart":
				var err error
				e, err = load(e.store, e.connect)
				if err != nil {
					t.Fatal(err)
				}
			case "rebind":
				e.alive = func() bool { return false }
			case "detach":
				e.detach(r.Binding)
			case "offline":
				e.offline(e.s.origin(), "disconnected")
			}
			old := r
			if reason != "offline" {
				r.Binding = e.bind(r, func() bool { return true }).Binding
			}
			e.refresh()
			r.Epoch = e.s.Epoch
			if !e.s.Online || !e.s.Paused || e.s.firstUse() || r.Epoch <= old.Epoch ||
				e.do(old, false).Error == "" || e.do(r, false).Error == "" || len(w.sent) != 0 {
				t.Fatal("first use survived interruption")
			}
			r.Op, r.ID = "resume", "resume"
			out := e.do(r, false)
			if out.View == nil || out.View.Paused || len(w.sent) != 0 {
				t.Fatal("resume must only enable")
			}
			old.ID, old.Op = "late", "pause"
			r.Op, r.ID, r.Epoch = "task", "later", out.View.Epoch
			if e.do(old, true).Error == "" || e.do(r, false).Error != "" || len(w.sent) != 1 {
				t.Fatal("late pause disrupted a new term")
			}
		})
	}
}

func TestPromptCommitBoundary(t *testing.T) {
	for _, failure := range []string{"write", "expiry", "binding"} {
		t.Run(failure, func(t *testing.T) {
			e, w, r := firstOrder(t)
			switch failure {
			case "write":
				e.store = brokenStore{e.store}
			case "expiry":
				end := time.Now().Add(40 * time.Millisecond)
				e.s.Expires = end.UnixMilli()
				e.store = delayedCommit{e.store, end}
			case "binding":
				e.alive = func() bool { return !e.s.Task.Start }
			}
			out := e.do(r, false)
			if out.Error == "" || out.View != nil || !e.s.Paused || len(w.sent) != 0 {
				t.Fatal("operation escaped commit boundary")
			}
			if failure == "write" {
				if !e.failed || e.s.Task.Start {
					t.Fatal("failed write treated as committed")
				}
			} else if !e.s.Task.Start || e.s.Epoch <= r.Epoch {
				t.Fatal("committed attempt not fenced")
			}
		})
	}
}

func TestPromptUnknownAndRestart(t *testing.T) {
	e, w, r := firstOrder(t)
	w.read = func() (worker.Report, error) { return worker.Report{}, io.EOF }
	e.do(r, false)
	restored, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	r.Binding = restored.bind(r, func() bool { return true }).Binding
	query := r
	query.Op, query.Epoch = "view", 0
	for _, req := range []request{query, r} {
		out := restored.do(req, false)
		if out.View == nil || !out.View.Paused || out.Control != nil || out.View.Task == nil ||
			out.View.Task.ID != r.ID || out.View.Task.Received || len(w.sent) != 1 {
			t.Fatal("unknown start was lost, redelivered or treated as received")
		}
	}
	w.read, w.report.Task = nil, w.sent[0]
	restored.refresh()
	if !restored.do(query, false).View.Task.Received || len(w.sent) != 1 {
		t.Fatal("original receipt missing")
	}
}

func TestPromptArchivedStartCostsOneControl(t *testing.T) {
	e, w, r := firstOrder(t)
	next := complete(t, e, w, r, 1)
	next.Op = "task"
	complete(t, e, w, next, 2)
	for i := 1; i < maxControls; i++ {
		change := r
		change.Op, change.ID, change.Epoch = "pause", token(), e.s.Epoch
		if e.s.Paused {
			change.Op = "resume"
		}
		if out := e.do(change, false); out.Error != "" {
			t.Fatalf("control %d failed: %s", i, out.Error)
		}
	}
	prior := e.do(r, false)
	if prior.View == nil || !prior.View.History || prior.View.Result.Difference != 1 || !prior.View.ResumeBlocked ||
		!e.s.view().ResumeBlocked || !e.s.Paused || len(w.sent) != 4 {
		t.Fatal("lost first dispatch or miscounted activation after archive")
	}
	r.Op, r.ID, r.Epoch = "resume", "extra", e.s.Epoch
	if e.do(r, false).Error != exhausted {
		t.Fatal("resume consumed the final pause slot")
	}
}
