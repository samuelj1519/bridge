package single

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"bridge/internal/worker"
)

const questionEvents = "task_registered task_received question"
const answerEvents = questionEvents + " answer_registered answer_received"
const resultEvents = answerEvents + " result"

func checkEvents(t *testing.T, v *view, kinds string, unknown int) []event {
	t.Helper()
	if v == nil || v.Events == nil || v.History != (v.UpdatedAt == 0) {
		t.Fatalf("missing events or incorrect status time: %+v", v)
	}
	want := strings.Fields(kinds)
	if len(v.Events) != len(want) {
		t.Fatalf("expected %q, got %v", kinds, v.Events)
	}
	for i, ev := range v.Events {
		if ev.Kind != want[i] || (ev.At == 0) != (i < unknown) {
			t.Fatalf("expected %q with %d unknown times, got %v", kinds, unknown, v.Events)
		}
	}
	return v.Events
}

func TestEventsRegisteredBeforeSend(t *testing.T) {
	start := time.Now().UnixMilli()
	e, w, r := setup(t)
	checkEvents(t, e.s.view(), "", 0)
	// Lose the host after registration, just before writing to the worker.
	e.alive = func() bool { return e.s.Task.Command.ID == "" }
	if v := e.do(r, false); v.Error == "" || len(w.sent) != 0 {
		t.Fatal("host loss did not prevent dispatch")
	}
	out := e.do(request{Op: "lookup", ID: r.ID}, true)
	if out.View == nil || out.View.Task.Received || !out.View.Paused {
		t.Fatal("registration not preserved")
	}
	data, err := json.Marshal(out.View)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct {
		UpdatedAt int64
		Events    []map[string]any
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	if len(wire.Events) != 1 || len(wire.Events[0]) != 2 || wire.Events[0]["kind"] != "task_registered" {
		t.Fatalf("expected only registration, got %v", wire.Events)
	}
	at, ok := wire.Events[0]["at"].(float64)
	now := time.Now().UnixMilli()
	if !ok || int64(at) < start || int64(at) > now || wire.UpdatedAt < start || wire.UpdatedAt > now {
		t.Fatal("missing service timestamps")
	}
}

func TestEventsFollowFactsWhenClockMovesBack(t *testing.T) {
	e, w, r := setup(t)
	checkEvents(t, e.do(r, false).View, "task_registered", 0)
	// Simulate a registration saved before a wall-clock correction.
	later := e.s.Expires + 1000
	e.s.Seen.TaskRegistered = later
	w.report.Task = w.sent[0]
	e.refresh()
	got := checkEvents(t, e.s.view(), "task_registered task_received", 0)
	if got[0].At != later || got[1].At >= later || got[1].At != e.s.UpdatedAt {
		t.Fatal("reordered, clamped or replaced the original times")
	}
}

func TestEventsPreserveFirstObservation(t *testing.T) {
	e, w, r := setup(t)
	registered := checkEvents(t, e.do(r, false).View, "task_registered", 0)
	w.report.Task = w.sent[0]
	e.refresh()
	receipt := checkEvents(t, e.s.view(), "task_registered task_received", 0)
	if registered[0] != receipt[0] || receipt[1].At != e.s.UpdatedAt {
		t.Fatal("receipt changed registration or lacked a commit time")
	}
	w.report.Code, w.report.Question, w.report.Version = "A3102", "question-1", 1
	e.refresh()
	q := checkEvents(t, e.s.view(), questionEvents, 0)
	if !slices.Equal(q[:2], receipt) || q[2].At != e.s.UpdatedAt {
		t.Fatal("question changed earlier facts")
	}
	seq := e.s.Seq
	e.refresh()
	w.report = worker.Report{Task: w.sent[0]}
	e.refresh()
	if e.s.Seq != seq || !slices.Equal(e.s.view().Events, q) {
		t.Fatal("duplicate or delayed prefix changed the timeline")
	}
	w.report.Code, w.report.Question, w.report.Version = "A3102", "other", 1
	e.refresh()
	if !e.s.Paused || !slices.Equal(e.s.view().Events, q) || e.s.Report.Question != "question-1" {
		t.Fatal("conflicting question replaced an accepted fact")
	}
}

func TestEventsAcrossRoundsAndRestart(t *testing.T) {
	e, w, r := setup(t)
	e.s.Limit = 2
	next := complete(t, e, w, r, 1)
	first := checkEvents(t, e.s.view(), resultEvents, 0)
	if first[1].At != first[2].At || first[4].At != first[5].At || first[5].At != e.s.UpdatedAt {
		t.Fatal("cumulative report did not record its new facts together")
	}
	// Repeat the order code under a new task and question. The worker still
	// presents the old result while the new receipt is outstanding.
	w.write = nil
	checkEvents(t, e.do(next, false).View, "task_registered", 0)
	w.report = worker.Report{Task: w.sent[2], Question: "question-2", Code: "A3102", Version: 1}
	e.refresh()
	second := checkEvents(t, e.s.view(), questionEvents, 0)
	restored, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{r.ID, "answer-1"} {
		old := restored.do(request{Op: "lookup", ID: id}, true).View
		if !old.History || old.UpdatedAt != 0 || old.Question.ID != "question-1" || !slices.Equal(old.Events, first) {
			t.Fatal("archived item changed on restart")
		}
	}
	now := restored.do(request{Op: "lookup", ID: next.ID}, true).View
	if now.History || !now.Paused || now.Question.ID != "question-2" || !slices.Equal(now.Events, second) || len(w.sent) != 3 {
		t.Fatal("second question lost or duplicated")
	}
}

func loadLegacyEvents(t *testing.T, e *engine) *engine {
	t.Helper()
	data, err := e.store.Load()
	var legacy map[string]json.RawMessage
	if err != nil || json.Unmarshal(data, &legacy) != nil {
		t.Fatal("cannot read fixture")
	}
	for _, field := range []string{"Seen", "Interrupted", "UpdatedAt"} {
		delete(legacy, field)
	}
	data, err = json.Marshal(legacy)
	if err != nil || e.store.Save(data) != nil {
		t.Fatal("cannot install legacy snapshot")
	}
	old, err := load(e.store, e.connect)
	if err != nil {
		t.Fatal(err)
	}
	return old
}

func TestEventsLegacySnapshot(t *testing.T) {
	e, w, r := withQuestion(t)
	checkEvents(t, e.do(r, false).View, questionEvents+" answer_registered", 0)
	old := loadLegacyEvents(t, e)
	old.refresh()
	checkEvents(t, old.s.view(), questionEvents+" answer_registered", 4)
	w.report.Answer = w.sent[1]
	w.report.Result = &worker.Result{Code: "A3124", Web: 20, Store: 21, Difference: 1}
	old.refresh()
	got := checkEvents(t, old.s.view(), resultEvents, 4)
	if got[4].At != got[5].At || got[5].At != old.s.UpdatedAt || len(w.sent) != 2 {
		t.Fatal("legacy progress gained synthetic times or was dispatched again")
	}
}

func TestEventsLegacyFailureHasNoTaskAttribution(t *testing.T) {
	e, w, _ := withQuestion(t)
	e.s.Real = true
	w.report = worker.Report{Problem: "unattributed failure"}
	e.refresh()
	old := loadLegacyEvents(t, e)
	v := old.s.view()
	checkEvents(t, v, questionEvents, 3)
	if !v.Paused || !v.ResumeBlocked {
		t.Fatal("lost the group stop when loading legacy evidence")
	}
}

func TestEventsAgentFailureScope(t *testing.T) {
	for _, scenario := range []string{"idle", "previous", "wrong challenge", "question", "answer", "complete"} {
		t.Run(scenario, func(t *testing.T) {
			e, w, r := setup(t)
			e.s.Real, e.s.Limit = true, 2
			next := complete(t, e, w, r, 1)
			first := checkEvents(t, e.s.view(), resultEvents, 0)
			w.write = nil
			want := "task_registered"
			if scenario != "complete" {
				checkEvents(t, e.do(next, false).View, want, 0)
			}
			switch scenario {
			case "idle":
				w.report = worker.Report{}
			case "wrong challenge":
				w.report = worker.Report{Task: w.sent[2]}
				w.report.Task.Challenge = "different"
			case "question", "answer":
				w.report = worker.Report{Task: w.sent[2], Question: "q2", Code: "A3102", Version: 1}
				want = questionEvents + " interrupted"
				if scenario == "answer" {
					e.refresh()
					answer := next
					answer.ID, answer.Op, answer.Task = "answer-2", "answer", next.ID
					answer.Question, answer.Version, answer.Choice = "q2", 1, "code"
					checkEvents(t, e.do(answer, false).View, questionEvents+" answer_registered", 0)
					w.report.Answer = w.sent[3]
					want = answerEvents + " interrupted"
				}
			case "complete":
				want = resultEvents
			}
			w.report.Problem = "private failure details"
			e.refresh()
			before := checkEvents(t, e.s.view(), want, 0)
			data, err := e.store.Load()
			if err != nil || bytes.Contains(data, []byte(w.report.Problem)) {
				t.Fatal("diagnostic leaked to snapshot or snapshot missing")
			}
			restored, err := load(e.store, e.connect)
			if err != nil {
				t.Fatal(err)
			}
			v := restored.s.view()
			if !v.Paused || !v.ResumeBlocked || v.Online || !slices.Equal(v.Events, before) {
				t.Fatal("group failure or task evidence lost after restart")
			}
			old := restored.do(request{Op: "lookup", ID: r.ID}, true).View
			if !slices.Equal(old.Events, first) {
				t.Fatal("group failure changed a completed task")
			}
		})
	}
}

func TestEventsFailedSave(t *testing.T) {
	e, w, r := withQuestion(t)
	before := checkEvents(t, e.do(r, false).View, questionEvents+" answer_registered", 0)
	w.report.Answer = w.sent[1]
	w.report.Result = &worker.Result{Code: "A3124", Web: 64, Store: 62, Difference: 2}
	db := e.store
	e.store = brokenStore{db}
	e.refresh()
	out := e.do(request{Op: "lookup", ID: r.ID}, true)
	if out.View != nil || out.Error != storageError || !slices.Equal(e.s.view().Events, before) {
		t.Fatal("published an unsaved result")
	}
	restored, err := load(db, e.connect)
	if err != nil || !slices.Equal(restored.s.view().Events, before) {
		t.Fatal("failed save changed durable events")
	}
}

func TestFixedAnswerResultWriteFailure(t *testing.T) {
	for _, choice := range []string{"sources", "code"} {
		t.Run(choice, func(t *testing.T) {
			e, w, r := withQuestion(t)
			r.Choice = choice
			w.write = func() {
				w.report.Answer = w.sent[1]
				w.report.Problem = "Worker could not save the record"
			}
			v := e.do(r, false).View
			events := checkEvents(t, v, answerEvents+" interrupted", 0)
			if !v.Answer.Received || !v.Paused || v.Online || !v.ResumeBlocked || v.Result != nil ||
				!strings.Contains(v.Reason, "incomplete") || strings.Contains(v.Reason, "Agent") {
				t.Fatalf("unexpected incomplete fixed answer: %+v", v)
			}
			raw, err := e.store.Load()
			if err != nil || bytes.Contains(raw, []byte(w.report.Problem)) {
				t.Fatal("worker diagnostic stored")
			}
			restored, err := load(e.store, e.connect)
			if err != nil {
				t.Fatal(err)
			}
			v = restored.do(request{Op: "lookup", ID: r.ID}, true).View
			if !v.ResumeBlocked || v.Result != nil || v.Answer.ID != r.ID || v.Answer.Choice != choice ||
				!slices.Equal(v.Events, events) || !v.Answer.Received {
				t.Fatal("lost incomplete answer across restart")
			}
			r.Binding = restored.bind(r, func() bool { return true }).Binding
			if restored.do(r, false).Error != "" {
				t.Fatal("lookup by the same answer failed")
			}
			resume := request{Session: r.Session, Key: r.Key, Binding: r.Binding, Op: "resume", Epoch: restored.s.Epoch, ID: "resume-fixed"}
			if restored.do(resume, false).Error == "" || len(w.sent) != 2 {
				t.Fatal("interrupted answer allowed new work")
			}
		})
	}
}

func TestFixedAnswerRejectsInvalidFailure(t *testing.T) {
	for _, alter := range []func(*worker.Report){
		func(p *worker.Report) { p.Problem = "Duplicate or mismatched instruction" },
		func(p *worker.Report) { p.Problem = "Could not persist the receipt" },
		func(p *worker.Report) { p.Task.Challenge = "other" },
		func(p *worker.Report) { p.Answer.ID = "other" },
		func(p *worker.Report) { p.Answer.Challenge = "other" },
		func(p *worker.Report) { p.Answer.Choice = "code" },
		func(p *worker.Report) { p.Question = "other" },
		func(p *worker.Report) { p.Version++ },
		func(p *worker.Report) { p.Answer = worker.Command{} },
		func(p *worker.Report) { p.Result = &worker.Result{Code: p.Code, Web: 5, Store: 8, Difference: 3} },
	} {
		e, w, r := withQuestion(t)
		w.write = func() {
			w.report.Answer = w.sent[1]
			w.report.Problem = "Worker could not save the record"
			alter(&w.report)
		}
		v := e.do(r, false).View
		checkEvents(t, v, questionEvents+" answer_registered", 0)
		if v.Answer.Received || v.Result != nil || v.ResumeBlocked {
			t.Fatalf("invalid proof accepted: %+v", w.report)
		}
	}
	e, w, r := setup(t)
	complete(t, e, w, r, 1)
	w.report.Result, w.report.Problem = nil, "Worker could not save the record"
	e.refresh()
	checkEvents(t, e.s.view(), resultEvents, 0)
}

func TestFixedAnswerFailureKeepsHistory(t *testing.T) {
	e, w, r := setup(t)
	e.s.Limit = 2
	next := complete(t, e, w, r, 1)
	prior := e.s.view()
	w.write = func() {
		w.report = worker.Report{Task: w.sent[2], Question: "q2", Version: 1, Code: "A3245"}
	}
	if out := e.do(next, false); out.Error != "" {
		t.Fatal(out.Error)
	}
	next.Op, next.ID, next.Task, next.Question, next.Version, next.Choice = "answer", "answer-2", next.ID, "q2", 1, "code"
	w.write = func() {
		w.report.Answer, w.report.Problem = w.sent[3], "Worker could not save the record"
	}
	checkEvents(t, e.do(next, false).View, answerEvents+" interrupted", 0)
	archived := e.do(request{Op: "lookup", ID: r.ID}, true).View
	if !archived.History || !archived.ResumeBlocked || !archived.Paused || strings.Contains(archived.Reason, "incomplete") ||
		!slices.Equal(archived.Events, prior.Events) || archived.Result == nil || *archived.Result != *prior.Result {
		t.Fatalf("failure attributed to the previous order: %+v", archived)
	}
}
