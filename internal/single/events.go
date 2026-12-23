package single

// Compare facts, not timestamps. A fact already in a legacy snapshot keeps
// its unknown time even when a later report advances the same task.
func (b *business) observe(prev business, at int64) {
	if b.Task.Command != prev.Task.Command {
		prev = business{}
		b.Seen.TaskRegistered = at
	}
	if b.Report.Task != prev.Report.Task {
		b.Seen.TaskReceived = at
	}
	if b.Report.Question != prev.Report.Question {
		b.Seen.Question = at
	}
	if b.Answer.Command != prev.Answer.Command {
		b.Seen.AnswerRegistered = at
	}
	if b.Report.Answer != prev.Report.Answer {
		b.Seen.AnswerReceived = at
	}
	if b.Report.Result != nil && prev.Report.Result == nil {
		b.Seen.Result = at
	}
	if b.Supplement.Command != prev.Supplement.Command {
		b.Seen.SupplementRegistered = at
	}
	if b.Report.Supplement != prev.Report.Supplement {
		b.Seen.SupplementReceived = at
	}
	if b.Report.SupplementResult != nil && prev.Report.SupplementResult == nil {
		b.Seen.SupplementResult = at
	}
	if b.Interrupted && !prev.Interrupted {
		b.Seen.Interrupted = at
	}
}

func (v *view) timeline(b business) []event {
	events := make([]event, 0, 10)
	add := func(present bool, kind string, at int64) {
		if present {
			events = append(events, event{Kind: kind, At: at})
		}
	}
	add(v.Task != nil, "task_registered", b.Seen.TaskRegistered)
	add(v.Task != nil && v.Task.Received, "task_received", b.Seen.TaskReceived)
	add(v.Question != nil, "question", b.Seen.Question)
	add(v.Answer != nil, "answer_registered", b.Seen.AnswerRegistered)
	add(v.Answer != nil && v.Answer.Received, "answer_received", b.Seen.AnswerReceived)
	add(v.Result != nil, "result", b.Seen.Result)
	add(v.Supplement != nil, "supplement_registered", b.Seen.SupplementRegistered)
	add(v.Supplement != nil && v.Supplement.Received, "supplement_received", b.Seen.SupplementReceived)
	add(v.SupplementResult != nil, "supplement_result", b.Seen.SupplementResult)
	add(b.Interrupted, "interrupted", b.Seen.Interrupted)
	return events
}
