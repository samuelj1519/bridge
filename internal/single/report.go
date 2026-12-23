package single

import (
	"regexp"

	"bridge/internal/worker"
)

var orderCode = regexp.MustCompile(`^A[0-9]{4}$`)

type origin struct {
	generation int
	epoch      int
	task       string
	supplement string
}

func (s snapshot) origin() origin {
	return origin{s.Generation, s.Epoch, s.Task.Command.ID, s.Supplement.Command.ID}
}

func (e *engine) offline(from origin, msg string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.unavailable() == "" && from == e.s.origin() {
		e.markOffline(msg)
	}
}

func (e *engine) markOffline(msg string) {
	s := e.s
	if s.Online || !s.Paused {
		e.freeze(msg, false)
	} else if s.Prompt && s.firstUse() && !s.FirstOffline {
		s.FirstOffline = true
		e.save(s)
	}
}

func (e *engine) refresh() {
	e.mu.Lock()
	if e.unavailable() != "" {
		e.mu.Unlock()
		return
	}
	from := e.s.origin()
	op := "query"
	if e.s.waitingOnMember() {
		op = "wait"
	}
	e.mu.Unlock()
	link, err := e.connect()
	if err != nil {
		e.offline(from, "Original worker unverified. Check the status.")
		return
	}
	defer link.Close()
	if link.Send(worker.Command{Op: op}) != nil {
		e.offline(from, "Original worker disconnected")
		return
	}
	e.receive(link, from, op)
}

func (e *engine) receive(link worker.Link, from origin, op string) {
	r, err := link.Read()
	if err != nil {
		e.offline(from, "Response unverified. Check the status.")
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.unavailable() != "" || from.task != e.s.Task.Command.ID || e.s.Report.Problem != "" {
		return
	}
	s := e.s
	// A failed result write can follow a durable receipt, even in fixed mode.
	// Keep the verified prefix without persisting private diagnostics.
	prefix := r
	prefix.Problem = ""
	validFailure := r.Problem != "" && s.accepts(prefix) && stage(prefix) >= stage(s.Report)
	failedAnswer := r.Problem == worker.RecordFailure && stage(prefix) == 3
	failedSupplement := prefix.Supplement.ID != "" && prefix.SupplementResult == nil
	if s.Real && r.Problem != "" || validFailure && (failedAnswer || failedSupplement) {
		if validFailure {
			s.Report = prefix
			// An idle failure or a previous result stops the group without
			// establishing an interruption of this particular task.
			s.Interrupted = r.Task.ID != "" && r.Result == nil || r.Supplement.ID != "" && r.SupplementResult == nil
		}
		s.Report.Problem = s.stoppedReason()
		s.freeze(s.Report.Problem, false)
		e.save(s)
		return
	}
	// The worker may still be reporting the preceding result if the next
	// attempt was reserved but never reached it. Never use it as a new receipt.
	if r.Task.ID != "" && r.Task.ID != s.Task.Command.ID {
		if prev, n, _ := s.find(r.Task.ID); n > 0 && n <= len(s.Past) && prev.accepts(r) {
			if !s.Online && op == "query" && from == s.origin() && s.Report == (worker.Report{}) &&
				n == len(s.Past) && prev.complete() && stage(r) == stage(prev.Report) &&
				s.Task.Command.Task == r.Task.ID && s.Task.Command.AfterSupplement == r.Supplement.ID {
				s.Online = true
				e.save(s)
			}
			return
		}
	}
	if !s.accepts(r) || len(s.Past) != 0 && r.Task.ID == "" {
		if s.origin() == from {
			e.markOffline("Original worker response mismatch. Verification pending.")
		}
		return
	}
	// Concurrent reads can finish in reverse order. An older prefix cannot
	// erase a known receipt, question or result.
	if stage(r) < stage(s.Report) {
		return
	}
	if s.Online && stage(r) == stage(s.Report) {
		return
	}
	s.Report = r
	if s.origin() == from {
		s.Online = true
		s.FirstOffline = false
	}
	if e.save(s) && s.waitingOnMember() {
		// Coalesce hints. The next read always checks the current target again.
		select {
		case e.wake <- struct{}{}:
		default:
		}
	}
}

func (s snapshot) waitingOnMember() bool {
	n := stage(s.Report)
	return (n == 1 || n == 3) && s.Report.Problem == "" && s.Target.CanWait()
}

func stage(r worker.Report) int {
	switch {
	case r.SupplementResult != nil:
		return 6
	case r.Supplement.ID != "":
		return 5
	case r.Result != nil:
		return 4
	case r.Answer.ID != "":
		return 3
	case r.Question != "":
		return 2
	case r.Task.ID != "":
		return 1
	default:
		return 0
	}
}

func (s business) accepts(r worker.Report) bool {
	if r.Problem != "" {
		return false
	}
	if r.Task == (worker.Command{}) {
		return r == (worker.Report{})
	}
	if r.Task != s.Task.Command {
		return false
	}
	if r.Question == "" {
		return r == (worker.Report{Task: r.Task})
	}
	if !identifier.MatchString(r.Question) || r.Version != 1 || !orderCode.MatchString(r.Code) {
		return false
	}
	p := s.Report
	if p.Question != "" && (p.Question != r.Question || p.Version != r.Version || p.Code != r.Code) {
		return false
	}
	if r.Result == nil && (r.CanSupplement || r.Supplement != (worker.Command{}) || r.SupplementResult != nil) {
		return false
	}
	if r.Answer == (worker.Command{}) {
		return r.Result == nil
	}
	if r.Answer != s.Answer.Command {
		return false
	}
	v := r.Result
	if v == nil {
		return true
	}
	if v.Code != r.Code || p.Result != nil && (*v != *p.Result || r.CanSupplement != p.CanSupplement) {
		return false
	}
	if r.Answer.Choice == "sources" {
		return !r.CanSupplement && r.Supplement == (worker.Command{}) && r.SupplementResult == nil && validAmounts(*v)
	}
	if r.Answer.Choice != "code" || *v != (worker.Result{Code: r.Code}) {
		return false
	}
	if r.Supplement == (worker.Command{}) {
		return r.SupplementResult == nil
	}
	if !r.CanSupplement || r.Supplement != s.Supplement.Command {
		return false
	}
	extra := r.SupplementResult
	return extra == nil || extra.Code == r.Code && validAmounts(*extra) &&
		(p.SupplementResult == nil || *p.SupplementResult == *extra)
}

func validAmounts(v worker.Result) bool {
	if v.Web < 1 || v.Web > 999999 || v.Store < 1 || v.Store > 999999 {
		return false
	}
	d := v.Web - v.Store
	if d < 0 {
		d = -d
	}
	return d > 0 && d == v.Difference
}
