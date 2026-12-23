package worker

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

type closeAfterCommit struct{ log *os.File }

func (c closeAfterCommit) Write(b []byte) (int, error) {
	return len(b), c.log.Close()
}

func TestFixedAnswerReceiptPrecedesResultWrite(t *testing.T) {
	log, err := os.CreateTemp(temp(t), "log")
	check(t, err)
	defer log.Close()
	task := Command{Op: "task", ID: "one", Challenge: "first"}
	answer := Command{Op: "answer", ID: "answer", Challenge: "second", Task: task.ID,
		Question: "q1", Version: 1, Choice: "sources"}
	m := reviewer{log: log, committed: json.NewEncoder(closeAfterCommit{log}), round: 1, limit: 1,
		report: Report{Task: task, Question: "q1", Code: "A1234", Version: 1}, seen: map[string]bool{task.ID: true}}
	got := m.receive(answer)
	if !m.seen[answer.ID] || got.Answer != answer || got.Result != nil || got.Problem != "Worker could not save the record" ||
		got != m.receive(Command{Op: "query"}) {
		t.Fatalf("lost durable receipt or reported a result after write failure: %+v", got)
	}
}

func TestWaitOrdering(t *testing.T) {
	root := temp(t)
	log, err := os.CreateTemp(root, "log")
	check(t, err)
	defer log.Close()
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		m := &reviewer{limit: 1, log: log, committed: json.NewEncoder(io.Discard),
			next: make(chan review, 1), seen: make(map[string]bool)}
		go m.process(ctx, root)
		begin := time.Now()
		if m.wait(ctx) != (Report{}) || time.Since(begin) != 0 {
			t.Fatal("idle wait blocked")
		}
		task := Command{Op: "task", ID: "early", Challenge: "initial"}
		r := m.receive(task)
		if got := m.wait(ctx); got != r || got.Task != task || time.Since(begin) != 180*time.Millisecond {
			t.Fatalf("expected bounded wait for sample, got %+v after %s", got, time.Since(begin))
		}
		begin = time.Now()
		canceled, cancel := context.WithCancel(ctx)
		interrupted := make(chan Report, 1)
		go func() { interrupted <- m.wait(canceled) }()
		replies := make(chan Report, 2)
		for range 2 {
			go func() { replies <- m.wait(ctx) }()
		}
		synctest.Wait()
		if len(replies) != 0 || len(interrupted) != 0 || m.receive(Command{Op: "query"}) != r {
			t.Fatal("wait returned early or prevented query")
		}
		cancel()
		if <-interrupted != r || time.Since(begin) != 0 {
			t.Fatal("cancel did not end the wait independently")
		}
		injectSample(t, root, "sample.json", 314)
		q := <-replies
		if q.Question == "" || q.Task != task || <-replies != q || time.Since(begin) > 20*time.Millisecond {
			t.Fatalf("missed question update %+v after %s", q, time.Since(begin))
		}
		begin = time.Now()
		if m.wait(ctx) != q || time.Since(begin) != 0 {
			t.Fatal("wait blocked while awaiting human input")
		}
	})
}

func TestWaitReadOnly(t *testing.T) {
	root := temp(t)
	socket, _ := hcFixture(t, root)
	startMember(t, root)
	pin, err := Pin(t.Context(), root, socket, "t1b")
	check(t, err)
	wait := Command{Op: "wait"}
	b, err := json.Marshal(wait)
	check(t, err)
	if string(b) != `{"Op":"wait"}` {
		t.Fatalf("unexpected wait body %s", b)
	}
	if r := exchange(t, root, pin, wait, false); r != (Report{}) {
		t.Fatalf("nonempty idle report %+v", r)
	}
	task := Command{Op: "task", ID: "one", Challenge: "original"}
	initial := exchange(t, root, pin, task, false)
	for _, bad := range []Command{
		{Op: "wait", ID: "one"}, {Op: "wait", Challenge: task.Challenge},
		{Op: "wait", Task: task.ID}, {Op: "wait", Question: "hint"},
		{Op: "wait", Version: 1}, {Op: "wait", Choice: "code"},
	} {
		link, err := Connect(t.Context(), root, pin)
		check(t, err)
		if link.Send(bad) == nil {
			t.Fatalf("accepted wait with arguments %+v", bad)
		}
		link.Close()
	}
	for _, body := range []string{`{"Op":"wait","ID":"one"}`, `{"Op":"wait","Version":0}`} {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		link, _, err := openMember(ctx, root, pin.PID)
		cancel()
		check(t, err)
		_, err = io.WriteString(link, body+"\n")
		check(t, err)
		if _, err := link.Read(); err == nil {
			t.Fatalf("invalid wire request returned a report: %s", body)
		}
		link.Close()
	}
	exchange(t, root, pin, wait, true)
	if r := exchange(t, root, pin, wait, false); r != initial || r.Task != task {
		t.Fatalf("wait modified receipt %+v", r)
	}
	injectSample(t, root, "sample.json", 333)
	var q Report
	until(t, func() bool {
		q = exchange(t, root, pin, Command{Op: "query"}, false)
		return q.Question != ""
	})
	if r := exchange(t, root, pin, wait, false); r != q {
		t.Fatalf("missed question published before wait %+v", r)
	}
	for _, name := range []string{"member.jsonl", "committed.jsonl"} {
		data, err := os.ReadFile(filepath.Join(root, name))
		check(t, err)
		if strings.Count(string(data), `"kind":"task"`) != 1 || strings.Contains(string(data), "wait") {
			t.Fatalf("unexpected side effects in %s: %s", name, data)
		}
	}
}

func TestLiveAgentWait(t *testing.T) {
	root := temp(t)
	send := seriesFixture(t, root, 12, true)
	release := func(id string) Report {
		until(t, func() bool {
			data, _ := os.ReadFile(filepath.Join(root, "inputs"))
			return strings.Contains(string(data), " "+id+" ")
		})
		check(t, os.WriteFile(filepath.Join(root, "release-"+id), nil, 0600))
		return send(Command{Op: "wait"})
	}
	var result Report
	for i := 1; i <= 12; i++ {
		task := Command{Op: "task", ID: fmt.Sprintf("task-%d", i), Challenge: "original", Task: result.Task.ID}
		if r := send(task); r != (Report{Task: task}) {
			t.Fatalf("missing early task %+v", r)
		}
		file := "sample.json"
		if i > 1 {
			file = fmt.Sprintf("sample-%d.json", i)
		}
		injectSample(t, root, file, 424+i)
		q := release(task.ID)
		if q.Question == "" || q.Task != task || q.Problem != "" {
			t.Fatalf("missing question %+v", q)
		}
		answer := Command{Op: "answer", ID: fmt.Sprintf("answer-%d", i), Task: task.ID, Question: q.Question,
			Challenge: "reply", Version: 1, Choice: "sources"}
		if r := send(answer); r.Answer != answer || r.Result != nil {
			t.Fatalf("incorrect pending answer %+v", r)
		}
		result = release(answer.ID)
		if result.Result == nil || result.Result.Difference != 985-(424+i) || result.Answer != answer || result.Problem != "" {
			t.Fatalf("missing result %+v", result)
		}
		if !reflect.DeepEqual(send(Command{Op: "wait"}), result) {
			t.Fatal("completed result changed on wait")
		}
	}
	budget, err := os.ReadFile(filepath.Join(root, "budget"))
	check(t, err)
	if string(budget) != "12" {
		t.Fatalf("wrong agent limit %s", budget)
	}
	if send(Command{Op: "task", ID: "extra", Challenge: "extra", Task: result.Task.ID}).Problem == "" {
		t.Fatal("accepted thirteenth review")
	}
	inputs, err := os.ReadFile(filepath.Join(root, "inputs"))
	check(t, err)
	if strings.Count(string(inputs), "\n") != 24 {
		t.Fatalf("unexpected calls to substitute Agent: %s", inputs)
	}
}

func TestAgentExitWaitingForSample(t *testing.T) {
	root := temp(t)
	check(t, os.WriteFile(filepath.Join(root, "stop-before-input"), nil, 0600))
	send := seriesFixture(t, root, 12, true)
	task := Command{Op: "task", ID: "one", Challenge: "initial"}
	if r := send(task); r != (Report{Task: task}) {
		t.Fatalf("missing early receipt %+v", r)
	}
	until(t, func() bool { _, err := os.Stat(filepath.Join(root, "budget")); return err == nil })
	check(t, os.WriteFile(filepath.Join(root, "stop-now"), nil, 0600))
	failure := send(Command{Op: "wait"})
	if failure != (Report{Task: task, Problem: agentExited}) {
		t.Fatalf("lost receipt or premature exit %+v", failure)
	}
	injectSample(t, root, "sample.json", 241)
	for _, cmd := range []Command{{Op: "query"}, {Op: "wait"}, {Op: "task", ID: "next", Task: task.ID, Challenge: "later"}} {
		if send(cmd) != failure {
			t.Fatalf("failure did not stop series on %s", cmd.Op)
		}
	}
	b, err := os.ReadFile(filepath.Join(root, "committed.jsonl"))
	check(t, err)
	if strings.Count(string(b), "\n") != 1 {
		t.Fatalf("extra receipt %s", b)
	}
}
