package single

import (
	"encoding/json"
	"errors"
	"regexp"
	"time"

	"bridge/internal/worker"
)

var identifier = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`)

const maxControls = 64
const exhausted = "Control limit reached for this pairing. Existing records are read-only."

const storageError = "Records unavailable. Restart and check the original request."
const agentStopped = "Agent interrupted. This batch is read-only."
const pairExpired = "Pairing expired"

func load(db journal, connect dial) (*engine, error) {
	b, err := db.Load()
	if err != nil {
		return nil, err
	}
	e := &engine{store: db, connect: connect}
	if json.Unmarshal(b, &e.s) != nil || e.s.Pair.Key == "" || e.s.Pair.Session == "" || e.s.Expires <= 0 {
		return nil, errors.New("cannot read pairing")
	}
	if e.unavailable() == "" {
		e.freeze("Service restarted. Check the status before resuming.", false)
	}
	if e.failed {
		return nil, errors.New(storageError)
	}
	return e, nil
}

func (e *engine) save(s snapshot) bool {
	if e.failed || e.s.Expired {
		return false
	}
	s.UpdatedAt = time.Now().UnixMilli()
	if s.Expired || s.UpdatedAt >= s.Expires {
		s.Expired = true
		s.freeze(pairExpired, false)
	}
	s.Seq++
	s.business.observe(e.s.business, s.UpdatedAt)
	b, err := json.Marshal(s)
	e.failed = err != nil || e.store.Save(b) != nil
	if !e.failed {
		e.s = s
	}
	if e.changed != nil {
		close(e.changed)
		e.changed = nil
	}
	return !e.failed
}

// Called under mu or before publication. Persist the first observation even
// when paused, so a later clock rollback cannot reopen the pairing.
func (e *engine) unavailable() string {
	if e.failed {
		return storageError
	}
	if e.s.Expired {
		return pairExpired
	}
	if time.Now().UnixMilli() < e.s.Expires {
		return ""
	}
	s := e.s
	s.Expired = true
	if !e.save(s) {
		return storageError
	}
	return pairExpired
}

func (e *engine) freeze(reason string, online bool) bool {
	s := e.s
	s.freeze(reason, online)
	return e.save(s)
}

func (s *snapshot) freeze(reason string, online bool) {
	// Init writes revision 1. Its first load opens the initial term, but any
	// later freeze must fence a start even while the pairing is still paused.
	if !s.Paused || s.Prompt && s.Epoch == 1 && s.Seq > 1 {
		s.Epoch++
	}
	s.Paused, s.Reason, s.Online = true, reason, online
	s.FirstOffline = false
}

func (e *engine) bound(r request) bool {
	return e.s.Pair == (pair{r.Session, r.Key}) && e.binding != "" && r.Binding == e.binding && e.alive()
}

func (e *engine) bind(r request, alive func() bool) response {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.s.Pair != (pair{r.Session, r.Key}) {
		return reject("No active pairing")
	}
	if reason := e.unavailable(); reason != "" {
		return reject(reason)
	}
	if e.binding != "" && e.alive() {
		return reject("A host is already connected")
	}
	s := e.s
	if !s.Paused || s.Prompt && s.firstUse() {
		s.Epoch++
	}
	s.Generation++
	s.FirstOffline = false
	s.Paused, s.Reason = true, "Check the status before resuming dispatch."
	if s.firstUse() {
		s.Reason = "Dispatch disabled"
	}
	if !e.save(s) {
		return reject(storageError)
	}
	if reason := e.unavailable(); reason != "" {
		return reject(reason)
	}
	e.binding, e.alive = token(), alive
	return response{Binding: e.binding, View: e.s.view()}
}

func (e *engine) detach(binding string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if binding == e.binding {
		e.binding = ""
		if e.unavailable() == "" {
			e.freeze("Host disconnected", e.s.Online)
		}
	}
}

// A view can be overtaken by expiry or a failed write before encoding.
func (e *engine) current(out response) response {
	if out.View != nil {
		e.mu.Lock()
		defer e.mu.Unlock()
		if reason := e.unavailable(); reason != "" {
			return reject(reason)
		}
	}
	return out
}

func (s snapshot) limit() int {
	if s.Limit == 0 {
		return 1
	}
	return s.Limit
}

func (s snapshot) view() *view {
	return s.project(s.business, len(s.Past)+1)
}

// Local pause can close the initial term before the first host binds.
func (s snapshot) initialTerm() bool {
	return (s.Generation == 0 || s.Generation == 1) && s.Paused && len(s.Controls) == 0 && s.Task.Command.ID == "" && len(s.Past) == 0 &&
		(!s.Prompt || s.Epoch == 1 && s.Report.Problem == "")
}

func (s snapshot) firstUse() bool {
	return s.Generation == 1 && s.initialTerm()
}

func (s snapshot) controlsUsed() int {
	first := s.Task
	if len(s.Past) != 0 {
		first = s.Past[0].Task
	}
	if first.Start {
		return len(s.Controls) + 1
	}
	return len(s.Controls)
}

func (b business) canSupplement() bool {
	return b.Report.CanSupplement && b.Report.Problem == "" && b.Report.Result != nil &&
		b.Report.Answer.Choice == "code" && b.Supplement.Command.ID == ""
}

func (b business) pendingSupplement() bool {
	return b.Supplement.Command.ID != "" && b.Report.SupplementResult == nil
}

func (b business) complete() bool {
	return b.Report.Result != nil && !b.pendingSupplement()
}

func (s snapshot) stoppedReason() string {
	if s.pendingSupplement() {
		return "Follow-up incomplete. This batch is read-only."
	}
	if !s.Real && s.Interrupted && s.Report.Answer.ID != "" && s.Report.Result == nil {
		return "Answer received, processing incomplete. This batch is read-only."
	}
	return agentStopped
}

func (s snapshot) project(b business, n int) *view {
	v := &view{
		Round: n, Limit: s.limit(), Real: s.Real, Prompt: s.Prompt, History: n <= len(s.Past),
		Generation: s.Generation, Epoch: s.Epoch, Seq: s.Seq, Online: s.Online,
		Reason: s.Reason, Paused: s.Paused, Expires: s.Expires, Result: b.Report.Result,
		SupplementResult: b.Report.SupplementResult,
	}
	if s.Paused && s.controlsUsed() >= maxControls-1 {
		v.ResumeBlocked, v.Reason = true, exhausted
	}
	if s.Report.Problem != "" {
		v.ResumeBlocked, v.Reason = true, s.stoppedReason()
		if v.History && !s.Real && s.Interrupted && s.Report.Result == nil {
			v.Reason = "Dispatch stopped. This batch is read-only."
		}
	}
	if t := b.Task.Command; t.ID != "" {
		v.Task = &receipt{ID: t.ID, Received: b.Report.Task == t}
	}
	if a := b.Answer.Command; a.ID != "" {
		v.Answer = &receipt{ID: a.ID, Received: b.Report.Answer == a, Choice: a.Choice}
	}
	if c := b.Supplement.Command; c.ID != "" {
		v.Supplement = &receipt{ID: c.ID, Received: b.Report.Supplement == c}
	}
	if b.Report.Question != "" {
		v.Question = &question{ID: b.Report.Question, Code: b.Report.Code, Version: b.Report.Version}
	}
	v.Events = v.timeline(b)
	if !v.History {
		v.UpdatedAt = s.UpdatedAt
		v.FirstUse = s.firstUse()
		v.FirstOffline = s.Prompt && v.FirstUse && s.FirstOffline
		v.CanSupplement = b.canSupplement() && !v.ResumeBlocked
	}
	return v
}

func (s snapshot) find(id string) (business, int, attempt) {
	for i := len(s.Past); i >= 0; i-- {
		b := s.business
		if i < len(s.Past) {
			b = s.Past[i]
		}
		if b.Task.Command.ID == id {
			return b, i + 1, b.Task
		}
		if b.Answer.Command.ID == id {
			return b, i + 1, b.Answer
		}
		if b.Supplement.Command.ID == id {
			return b, i + 1, b.Supplement
		}
	}
	return business{}, 0, attempt{}
}

func (r request) validFields() bool {
	switch r.Op {
	case "answer":
		return r.Answer == "" && r.AfterSupplement == ""
	case "supplement":
		return r.Choice == "" && r.AfterSupplement == ""
	default:
		return r.Question == "" && r.Version == 0 && r.Choice == "" && r.Answer == "" &&
			(r.Op == "task" || r.Task == "" && r.AfterSupplement == "")
	}
}

// decide is called both before inspecting hc and at the final write boundary.
// A nil response means a live peer is still required to perform this operation.
func (e *engine) decide(r request, local bool) *response {
	fail := func(msg string) *response { return &response{Error: msg} }
	if !local && !e.bound(r) {
		return fail("Host disconnected")
	}
	if reason := e.unavailable(); reason != "" {
		return fail(reason)
	}
	s := e.s
	if local && r.Op != "pause" && r.Op != "view" && r.Op != "lookup" {
		return fail("Only pause and lookup are available")
	}
	if !r.validFields() {
		return fail("Parameter out of range")
	}
	if r.Op == "view" && r.ID == "" {
		return &response{View: s.view()}
	}
	if !identifier.MatchString(r.ID) {
		return fail("Invalid request ID")
	}
	for _, c := range s.Controls {
		if c.ID == r.ID {
			if r.Op != "lookup" && r.Op != "view" && (c.Op != r.Op || c.Epoch != r.Epoch) {
				return fail("Request ID conflict")
			}
			return &response{View: s.view(), Control: &c}
		}
	}
	if r.Op == "view" {
		return &response{View: s.view()}
	}
	if record, number, prior := s.find(r.ID); number != 0 {
		c := prior.Command
		if r.Op != "lookup" && (prior.Epoch != r.Epoch || prior.Start != (r.Op == "start") || c != r.command(c.Challenge)) {
			return fail("Request ID conflict")
		}
		return &response{View: s.project(record, number)}
	}
	if r.Op == "lookup" {
		return fail("Request not registered")
	}
	if r.Epoch != s.Epoch {
		return fail("State changed. Check the current status.")
	}
	switch r.Op {
	case "start":
		if !s.Prompt || !s.firstUse() || !s.Online {
			return fail("Cannot dispatch this task. Check the original request.")
		}
	case "pause", "resume":
		if s.Prompt && s.initialTerm() {
			if r.Op == "pause" {
				return nil
			}
			return fail("No order dispatched. Select Check order.")
		}
		if r.Op == "resume" && s.Report.Problem != "" {
			return fail(s.stoppedReason())
		}
		if s.Paused != (r.Op == "resume") {
			return fail("State changed. Check the current status.")
		}
		if r.Op == "resume" && s.controlsUsed() >= maxControls-1 {
			return fail(exhausted)
		}
	case "task":
		if s.Paused || s.Task.Command.ID != r.Task || r.AfterSupplement != s.Supplement.Command.ID ||
			r.Task != "" && (!s.complete() || len(s.Past)+1 >= s.limit()) {
			return fail("Cannot dispatch this task. Check the original request.")
		}
	case "answer", "supplement":
		if s.Paused || r.Task == "" || r.Task != s.Report.Task.ID || r.Question == "" ||
			r.Question != s.Report.Question || r.Version != s.Report.Version {
			return fail("Cannot answer this question. Check the original question.")
		}
		if r.Op == "answer" {
			if s.Answer.Command.ID != "" || (r.Choice != "sources" && r.Choice != "code") {
				return fail("Cannot answer this question. Check the original question.")
			}
		} else if !s.canSupplement() || r.Answer == "" || r.Answer != s.Report.Answer.ID {
			return fail("Follow-up unavailable for this order. Check the original request.")
		}
	default:
		return fail("Unknown operation")
	}
	return nil
}

func (r request) command(challenge string) worker.Command {
	if r.Op == "start" {
		r.Op = "task"
	}
	return worker.Command{Op: r.Op, ID: r.ID, Challenge: challenge, Task: r.Task, Question: r.Question,
		Version: r.Version, Choice: r.Choice, Answer: r.Answer, AfterSupplement: r.AfterSupplement}
}

// Check the cursor and subscribe under the same lock. A wakeup alone
// never authorizes a read, including after a detach or a failed save.
func (e *engine) waitView(r request) response {
	e.mu.Lock()
	out := e.decide(r, false)
	if out.View == nil || out.View.Seq != r.AfterSeq {
		e.mu.Unlock()
		return *out
	}
	if e.changed == nil {
		e.changed = make(chan struct{})
	}
	changed := e.changed
	e.mu.Unlock()
	remaining := time.Until(time.UnixMilli(out.View.Expires))
	select {
	case <-changed:
	case <-time.After(min(remaining, 750*time.Millisecond)):
	}
	r.AfterSeq = 0
	return e.do(r, false)
}

func (e *engine) do(r request, local bool) response {
	if r.AfterSeq != 0 {
		if local || r.Op != "view" || r.AfterSeq < 0 || r.ID != "" || r.Epoch != 0 {
			return reject("Invalid status query")
		}
		return e.waitView(r)
	}
	e.mu.Lock()
	if out := e.decide(r, local); out != nil {
		e.mu.Unlock()
		return *out
	}
	if r.Op == "pause" {
		defer e.mu.Unlock()
		return e.control(r)
	}
	origin := e.s.origin()
	e.mu.Unlock()
	link, err := e.connect()
	if err != nil {
		e.offline(origin, "Original worker unverified. Check the status.")
		return reject("Could not verify the original worker. Check the current status.")
	}
	defer link.Close()
	e.mu.Lock()
	if out := e.decide(r, local); out != nil {
		e.mu.Unlock()
		return *out
	}
	if r.Op == "resume" {
		defer e.mu.Unlock()
		return e.control(r)
	}
	cmd := r.command(token())
	s := e.s
	a := attempt{Generation: s.Generation, Command: cmd, Epoch: r.Epoch}
	switch r.Op {
	case "start":
		// One durable attempt authorizes only this order. A concurrent pause
		// must still be able to close the term the user saw before clicking.
		a.Start = true
		s.Paused, s.Reason = false, ""
		s.business = business{Task: a}
	case "task":
		if s.Task.Command.ID != "" {
			s.Past = append(s.Past, s.business)
		}
		s.business = business{Task: a}
	case "answer":
		s.Answer = a
	case "supplement":
		s.Supplement = a
	}
	// Persist an irrevocable attempt before sending. Stop and the bounded write
	// share this lock, but neither hc inspection nor the receipt wait holds it.
	if !e.save(s) {
		e.mu.Unlock()
		return reject(storageError)
	}
	bound := e.bound(r)
	if reason := e.unavailable(); reason != "" {
		e.mu.Unlock()
		return reject(reason)
	}
	if !bound {
		e.freeze("Control expired. Original request unverified.", s.Online)
		e.mu.Unlock()
		return reject("Control expired. Check the original request.")
	}
	origin = e.s.origin()
	err = link.Send(cmd)
	e.mu.Unlock()
	if err == nil {
		e.receive(link, origin, cmd.Op)
	} else {
		e.offline(origin, "Dispatch unverified. Check the status.")
	}
	return e.do(request{Op: "view", Key: r.Key, Session: r.Session, Binding: r.Binding}, false)
}

func (e *engine) control(r request) response {
	s := e.s
	c := control{Generation: s.Generation, ID: r.ID, Op: r.Op, Epoch: r.Epoch}
	s.Controls = append(s.Controls, c)
	s.Epoch++
	s.FirstOffline = false
	s.Paused = r.Op == "pause"
	if s.Paused {
		s.Reason = "Paused"
	} else {
		s.Reason = ""
		s.Online = true
	}
	if !e.save(s) {
		return reject(storageError)
	}
	if reason := e.unavailable(); reason != "" {
		return reject(reason)
	}
	return response{View: e.s.view(), Control: &c}
}
