package single

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"testing"
	"testing/synctest"
	"time"

	"bridge/internal/worker"
)

func withQuestion(t *testing.T) (*engine, *trace, request) {
	t.Helper()
	e, w, r := setup(t)
	w.write = func() { w.report = worker.Report{Task: w.sent[0], Question: "q1", Version: 1, Code: "A3124"} }
	out := e.do(r, false)
	if out.Error != "" || out.View.Question == nil || !out.View.Task.Received {
		t.Fatal("missing question")
	}
	w.write = nil
	r.Task, r.Op, r.ID, r.Question, r.Version, r.Choice = r.ID, "answer", "reply-1", "q1", 1, "sources"
	return e, w, r
}

func TestAnswerScopedAndOnce(t *testing.T) {
	e, w, r := withQuestion(t)
	for _, change := range []func(*request){
		func(p *request) { p.Question = "q2" }, func(p *request) { p.Task = "elsewhere" },
		func(p *request) { p.Version++ }, func(p *request) { p.Choice = "publish" },
		func(p *request) { p.ID = r.Task }, func(p *request) { p.Session = "another" },
	} {
		bad := r
		change(&bad)
		if v := e.do(bad, false); v.Error == "" || len(w.sent) != 1 {
			t.Fatal("wrong answer reached member")
		}
	}
	w.write = func() { w.report.Answer = w.sent[1] }
	if out := e.do(r, false); out.Error != "" || !out.View.Answer.Received || out.View.Result != nil {
		t.Fatal("receipt is not a result")
	}
	w.report.Result = &worker.Result{Code: "A3124", Web: 828, Store: 1128, Difference: 300}
	e.refresh()
	v := e.do(r, false)
	if v.Error != "" || v.View.Result == nil || v.View.Result.Difference != 300 {
		t.Fatal("no original result")
	}
	r.Choice = "code"
	if v := e.do(r, false); v.Error != "Request ID conflict" {
		t.Fatal("same ID, changed intent")
	}
	r.ID = "reply-2"
	if v := e.do(r, false); v.Error == "" || len(w.sent) != 2 {
		t.Fatal("duplicate delivery")
	}
	w.report = worker.Report{Task: w.sent[0]}
	e.refresh()
	if e.s.Report.Result == nil {
		t.Fatal("late snapshot erased result")
	}
}

func TestPausedAnswerAndStaleControls(t *testing.T) {
	e, w, r := withQuestion(t)
	stop := request{ID: "halt", Op: "pause", Epoch: r.Epoch}
	v := e.do(stop, true)
	if v.Error != "" || !v.View.Paused {
		t.Fatal("pause failed")
	}
	paused := r
	paused.Epoch = v.View.Epoch
	if e.do(paused, false).Error == "" {
		t.Fatal("answered during pause")
	}
	resume := request{Session: r.Session, Key: r.Key, Binding: r.Binding, ID: "resume2", Op: "resume", Epoch: v.View.Epoch}
	if e.do(resume, true).Error == "" {
		t.Fatal("local control granted dispatch")
	}
	fresh := e.do(resume, false)
	if fresh.Error != "" || fresh.View.Paused {
		t.Fatal("explicit resume failed")
	}
	if v := e.do(resume, false); v.View.Epoch != fresh.View.Epoch {
		t.Fatal("resumed twice")
	}
	if e.do(stop, true).View.Paused {
		t.Fatal("old stop affected new term")
	}
	stop.ID = "late"
	if e.do(stop, true).Error == "" || e.do(r, false).Error == "" || len(w.sent) != 1 {
		t.Fatal("old term accepted")
	}
	r.Epoch, r.ID = fresh.View.Epoch, "new-answer"
	if e.do(r, false).Error != "" || len(w.sent) != 2 {
		t.Fatal("fresh answer dropped")
	}
}

func TestDisconnectBeforeSend(t *testing.T) {
	e, w, r := setup(t)
	e.alive = func() bool { return false }
	second := e.bind(r, func() bool { return true })
	if second.Error != "" || !second.View.Paused || second.Binding == r.Binding {
		t.Fatal("reconnect restored permission")
	}
	e.detach(r.Binding)
	if e.do(r, false).Error == "" || len(w.sent) != 0 || e.binding != second.Binding {
		t.Fatal("stale host affected new connection")
	}
}

func TestOldReadFailureCannotPauseNextTerm(t *testing.T) {
	e, w, r := setup(t)
	reading, release := make(chan struct{}), make(chan struct{})
	w.read = func() (worker.Report, error) { close(reading); <-release; return worker.Report{}, io.EOF }
	done := make(chan response, 1)
	go func() { done <- e.do(r, false) }()
	<-reading
	stop := e.do(request{ID: "pause", Op: "pause", Epoch: r.Epoch}, true)
	resume := r
	resume.ID, resume.Op, resume.Epoch = "resume-next", "resume", stop.View.Epoch
	if v := e.do(resume, false); v.Error != "" || v.View.Paused {
		t.Fatal("not resumed")
	}
	close(release)
	<-done
	if e.s.Paused {
		t.Fatal("late transport error paused another term")
	}
}

type brokenStore struct{ journal }

func (b brokenStore) Save([]byte) error { return errors.New("disk full") }

func TestSaveFailurePreventsDelivery(t *testing.T) {
	e, w, r := setup(t)
	e.store = brokenStore{e.store}
	if e.do(r, false).Error != storageError || len(w.sent) != 0 {
		t.Fatal("unrecorded delivery")
	}
	if e.do(request{Op: "view"}, true).View != nil {
		t.Fatal("claimed known state after failed write")
	}
}

func TestLostAnswerReceiptKeepsOriginalSlot(t *testing.T) {
	e, w, r := withQuestion(t)
	w.read = func() (worker.Report, error) { return worker.Report{}, io.EOF }
	lost := e.do(r, false)
	if lost.View == nil || !lost.View.Paused || lost.View.Answer.Received || lost.View.Result != nil {
		t.Fatal("lost receipt treated as completion")
	}
	replacement := r
	replacement.ID = "new-id"
	replacement.Choice = "code"
	resume := request{Session: r.Session, Key: r.Key, Binding: r.Binding, Op: "resume", Epoch: lost.View.Epoch, ID: "resume-lost"}
	replacement.Epoch = e.do(resume, false).View.Epoch
	if e.do(replacement, false).Error == "" || len(w.sent) != 2 {
		t.Fatal("uncertain answer reissued under a new ID")
	}
	w.read = nil
	w.report.Answer = w.sent[1]
	w.report.Result = &worker.Result{Code: "A3124", Web: 930, Store: 820, Difference: 110}
	e.refresh()
	v := e.do(request{Op: "lookup", ID: r.ID}, true)
	if !v.View.Answer.Received || v.View.Result == nil || v.View.Result.Difference != 110 || len(w.sent) != 2 {
		t.Fatal("query failed to settle original answer")
	}
}

func TestAttemptIsDurableBeforeWriting(t *testing.T) {
	e, w, r := setup(t)
	var saved snapshot
	w.write = func() {
		b, err := e.store.Load()
		if err != nil || json.Unmarshal(b, &saved) != nil {
			t.Fatal("no durable state")
		}
		if e.mu.TryLock() {
			e.mu.Unlock()
			t.Fatal("stop could complete before the write")
		}
	}
	e.do(r, false)
	if len(w.sent) != 1 || saved.Task.Command != w.sent[0] || saved.Task.Command.Challenge == "" || saved.Report.Task.ID != "" {
		t.Fatal("attempt must precede receipt")
	}
}

type delayedCommit struct {
	journal
	until time.Time
}

func (d delayedCommit) Save(b []byte) error {
	time.Sleep(time.Until(d.until))
	return d.journal.Save(b)
}

func TestExpiresDuringCommit(t *testing.T) {
	for _, op := range []string{"bind", "pause", "answer"} {
		t.Run(op, func(t *testing.T) {
			e, w, r := withQuestion(t)
			if op == "bind" {
				e.detach(r.Binding)
			}
			end := time.Now().Add(40 * time.Millisecond)
			e.s.Expires = end.UnixMilli()
			e.store = delayedCommit{e.store, end}
			var out response
			switch op {
			case "bind":
				out = e.bind(r, func() bool { return true })
			case "pause":
				out = e.do(request{Op: op, ID: "pause-1", Epoch: r.Epoch}, true)
			default:
				out = e.do(r, false)
			}
			if out.View != nil || out.Binding != "" || out.Error == "" || len(w.sent) != 1 || !e.s.Paused {
				t.Fatal("expired response contains data or still permits dispatch")
			}
		})
	}
}

func TestExpirySurvivesClockRollback(t *testing.T) {
	for _, path := range []string{"lookup", "bind", "load", "report", "paused supervisor", "encode"} {
		t.Run(path, func(t *testing.T) {
			e, w, r := withQuestion(t)
			lookup := request{Op: "lookup", ID: r.Task}
			pending := e.do(lookup, true)
			if path == "paused supervisor" {
				if e.do(request{Op: "pause", ID: "before-expiry", Epoch: r.Epoch}, true).Error != "" {
					t.Fatal("cannot pause")
				}
			}
			e.s.Expires = time.Now().UnixMilli()
			before := e.s.Seq
			switch path {
			case "lookup":
				if e.do(lookup, true).View != nil {
					t.Fatal("expired lookup showed task")
				}
			case "bind":
				e.alive = func() bool { return false }
				if e.bind(r, func() bool { return true }).Binding != "" {
					t.Fatal("expired host bound")
				}
			case "load":
				raw, err := json.Marshal(e.s)
				if err != nil || e.store.Save(raw) != nil {
					t.Fatal("could not prepare legacy expired record")
				}
				e, err = load(e.store, e.connect)
				if err != nil {
					t.Fatal(err)
				}
			case "report":
				e.receive(w, e.s.origin(), "query")
			case "encode":
				if e.current(pending).View != nil {
					t.Fatal("expired view escaped before encoding")
				}
			case "paused supervisor":
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				done := make(chan error, 2)
				stopped := make(chan error, 1)
				e.wake = make(chan struct{})
				go func() { stopped <- e.supervise(ctx, cancel, done) }()
				// The second wake is accepted only after the first check.
				e.wake <- struct{}{}
				e.wake <- struct{}{}
				cancel()
				done <- nil
				done <- nil
				if err := <-stopped; err != nil {
					t.Fatal(err)
				}
			}
			if !e.s.Paused || e.s.Online || e.s.Seq != before+1 {
				t.Errorf("expiry did not durably pause once: paused=%v online=%v seq=%d", e.s.Paused, e.s.Online, e.s.Seq)
			}
			// The test bubble starts in 2000. The original deadline and
			// persistent record stay unchanged as wall time moves back.
			synctest.Test(t, func(t *testing.T) {
				if time.Now().UnixMilli() >= e.s.Expires {
					t.Fatal("test clock did not move back")
				}
				if v := e.do(lookup, true); v.View != nil || v.Error != "Pairing expired" || e.current(pending).View != nil {
					t.Error("clock rollback restored access")
				}
				restored, err := load(e.store, e.connect)
				if err != nil {
					t.Fatal(err)
				}
				if restored.bind(r, func() bool { return true }).Binding != "" ||
					restored.do(lookup, true).View != nil || restored.s.Seq != before+1 || len(w.sent) != 1 {
					t.Fatal("restart restored expired authority or repeated expiry")
				}
			})
		})
	}
}

func TestExpiryDuringFinalHostCheck(t *testing.T) {
	e, w, r := withQuestion(t)
	synctest.Test(t, func(t *testing.T) {
		e.s.Expires = time.Now().Add(time.Second).UnixMilli()
		e.alive = func() bool {
			if e.s.Answer.Command.ID != "" {
				time.Sleep(time.Second)
			}
			return true
		}
		out := e.do(r, false)
		if out.View != nil || out.Error != "Pairing expired" || len(w.sent) != 1 || !e.s.Paused {
			t.Fatalf("dispatched after expiry during host check: %+v %v", out, w.sent)
		}
	})
}

func TestExpiryWriteFailureClosesBusiness(t *testing.T) {
	e, w, r := withQuestion(t)
	e.store = brokenStore{e.store}
	e.s.Expires = time.Now().UnixMilli()
	if v := e.do(request{Op: "view"}, true); v.View != nil || v.Error != storageError {
		t.Fatalf("expiry write failure was hidden: %+v", v)
	}
	synctest.Test(t, func(t *testing.T) {
		if v := e.do(r, false); v.Error != storageError || v.View != nil || len(w.sent) != 1 {
			t.Fatal("storage failure did not close dispatch")
		}
	})
}

func TestViewByControlIDDoesNotReplay(t *testing.T) {
	e, w, r := setup(t)
	stop := request{ID: "stop-2", Epoch: r.Epoch, Op: "pause"}
	p := e.do(stop, true)
	resume := r
	resume.ID, resume.Op, resume.Epoch = "resume-3", "resume", p.View.Epoch
	next := e.do(resume, false)
	for _, old := range []request{resume, stop} {
		query := request{Op: "view", Session: r.Session, Key: r.Key, Binding: r.Binding, ID: old.ID}
		out := e.do(query, false)
		if out.Control == nil || out.Control.ID != old.ID || out.Control.Epoch != old.Epoch || out.Control.Op != old.Op || out.View.Paused || out.View.Seq != next.View.Seq {
			t.Fatal("missing original control or lookup changed its effect")
		}
		query.Session = "another"
		if v := e.do(query, false); v.View != nil || v.Control != nil {
			t.Fatal("neighbor learned a control")
		}
	}
	if v := e.do(request{Op: "view", ID: "not-found"}, true); v.Control != nil || v.View.Paused || len(w.sent) != 0 {
		t.Fatal("invented confirmation")
	}
}

func TestReserveLastControlForPause(t *testing.T) {
	e, _, r := setup(t)
	for i := 1; i <= 32; i++ {
		stop := e.do(request{Op: "pause", ID: token(), Epoch: r.Epoch}, true)
		if stop.Error != "" || !stop.View.Paused {
			t.Fatal("ran out of stop capacity")
		}
		r.ID, r.Op, r.Epoch = token(), "resume", stop.View.Epoch
		next := e.do(r, false)
		if i == 32 {
			if next.Error == "" || !e.s.Paused || len(e.s.Controls) != 64 ||
				!stop.View.ResumeBlocked || stop.View.Reason != next.Error {
				t.Fatal("over budget or lost stop")
			}
		} else {
			if next.Error != "" || next.View.Paused {
				t.Fatal("unexpected refusal")
			}
			r.Epoch = next.View.Epoch
		}
	}
}
