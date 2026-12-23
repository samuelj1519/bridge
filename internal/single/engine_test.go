package single

import (
	"errors"
	"io"
	"path/filepath"
	"testing"
	"time"

	"bridge/internal/ledger"
	"bridge/internal/worker"
)

type trace struct {
	sent   []worker.Command
	report worker.Report
	read   func() (worker.Report, error)
	write  func()
}

func (w *trace) Send(c worker.Command) error {
	if c.Op == "query" {
		return nil
	}
	w.sent = append(w.sent, c)
	if w.write != nil {
		w.write()
	}
	return nil
}
func (w *trace) Read() (worker.Report, error) {
	if w.read != nil {
		return w.read()
	}
	return w.report, nil
}
func (*trace) Close() error { return nil }

func setup(t *testing.T) (*engine, *trace, request) {
	t.Helper()
	d, err := ledger.Open(filepath.Join(t.TempDir(), "state"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	w := &trace{}
	e := &engine{store: d, connect: func() (worker.Link, error) { return w, nil }}
	e.s = snapshot{Pair: pair{Session: "chat-a", Key: "secret"}, Expires: time.Now().Add(time.Minute).UnixMilli(), Paused: true}
	b := e.bind(request{Session: "chat-a", Key: "secret"}, func() bool { return true })
	if b.Error != "" {
		t.Fatal(b.Error)
	}
	r := request{Session: "chat-a", Key: "secret", Binding: b.Binding, Op: "resume", ID: "resume-1", Epoch: b.View.Epoch}
	v := e.do(r, false)
	if v.Error != "" || v.View.Paused {
		t.Fatalf("resume %+v", v)
	}
	r.Epoch = v.View.Epoch
	r.Op, r.ID = "task", "task-1"
	return e, w, r
}

func TestPauseWhileChecking(t *testing.T) {
	e, w, r := setup(t)
	checked, release := make(chan struct{}), make(chan struct{})
	e.connect = func() (worker.Link, error) { close(checked); <-release; return w, nil }
	done := make(chan response, 1)
	go func() { done <- e.do(r, false) }()
	<-checked
	p := e.do(request{Op: "pause", ID: "pause-1", Epoch: r.Epoch}, true)
	if p.Error != "" || !p.View.Paused {
		t.Fatalf("pause %+v", p)
	}
	close(release)
	if out := <-done; out.Error == "" || len(w.sent) != 0 {
		t.Fatalf("sent after stop %+v", w.sent)
	}
}

func TestUnknownSurvivesRestart(t *testing.T) {
	e, w, r := setup(t)
	w.read = func() (worker.Report, error) { return worker.Report{}, io.EOF }
	e.do(r, false)
	if len(w.sent) != 1 {
		t.Fatal("expected one delivery")
	}
	e.do(r, false)
	if len(w.sent) != 1 {
		t.Fatal("redelivery")
	}
	restored, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	if !restored.s.Paused || restored.s.Report.Task.ID != "" {
		t.Fatal("restart inferred receipt or resumed")
	}
	w.read = nil
	w.report.Task = w.sent[0]
	w.report.Task.Challenge = "wrong"
	restored.refresh()
	if restored.s.Report.Task.ID != "" {
		t.Fatal("accepted wrong challenge")
	}
	w.report.Task = w.sent[0]
	restored.refresh()
	if restored.s.Report.Task != w.sent[0] || len(w.sent) != 1 {
		t.Fatal("original receipt missing")
	}
}

func TestStopDoesNotWaitForReceipt(t *testing.T) {
	e, w, r := setup(t)
	reading, release := make(chan struct{}), make(chan struct{})
	w.read = func() (worker.Report, error) { close(reading); <-release; return worker.Report{Task: w.sent[0]}, nil }
	done := make(chan response, 1)
	go func() { done <- e.do(r, false) }()
	<-reading
	v := e.do(request{Op: "pause", Epoch: r.Epoch, ID: "pause-1"}, true)
	if v.Error != "" || !v.View.Paused || v.View.Task.Received {
		t.Fatal("stop or receipt premature")
	}
	close(release)
	<-done
	if !e.s.Paused || e.s.Report.Task.ID != r.ID || len(w.sent) != 1 {
		t.Fatal("lost report after pause")
	}
}

func TestUnauthorizedAndOffline(t *testing.T) {
	for _, f := range []func(*engine, *request){
		func(e *engine, r *request) { r.Key = "another" },
		func(e *engine, r *request) { r.Session = "neighbor" },
		func(e *engine, r *request) { r.Binding = "old" },
		func(e *engine, r *request) { e.s.Expires = time.Now().UnixMilli() },
		func(e *engine, r *request) {
			e.connect = func() (worker.Link, error) { return nil, errors.New("member changed") }
		},
	} {
		e, w, r := setup(t)
		f(e, &r)
		if v := e.do(r, false); v.Error == "" || v.View != nil || len(w.sent) != 0 {
			t.Fatalf("unauthorized %+v", v)
		}
	}
}
