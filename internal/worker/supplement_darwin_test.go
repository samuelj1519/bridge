package worker

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestSupplementWire(t *testing.T) {
	const wire = `{"Op":"supplement","ID":"extra","Challenge":"proof","Task":"one","Question":"q","Version":1,"Answer":"original"}`
	var c Command
	check(t, decode([]byte(wire), &c))
	data, err := json.Marshal(c)
	check(t, err)
	if string(data) != wire {
		t.Fatalf("lost supplement association: %s", data)
	}
	data, err = json.Marshal(Report{})
	check(t, err)
	if string(data) != `{"Task":{},"Answer":{},"Question":"","Code":"","Version":0,"Result":null,"Problem":""}` {
		t.Fatalf("changed legacy report: %s", data)
	}
}

func askOrder(t *testing.T, root string, send func(Command) Report, task Command, file string, web int, agent bool) Command {
	t.Helper()
	if r := send(task); r != (Report{Task: task}) {
		t.Fatalf("missing task receipt or prior state carried over: %+v", r)
	}
	injectSample(t, root, file, web)
	if agent {
		check(t, os.WriteFile(filepath.Join(root, "release-"+task.ID), nil, 0600))
	}
	var q Report
	until(t, func() bool { q = send(Command{Op: "wait"}); return q.Question != "" })
	if q.Code != "A0404" || q.CanSupplement || q.Problem != "" {
		t.Fatalf("unexpected question %+v", q)
	}
	return Command{Op: "answer", ID: "answer-" + task.ID, Task: task.ID, Challenge: "reply",
		Question: q.Question, Version: 1, Choice: "code"}
}

func supplementFor(a Command) Command {
	return Command{Op: "supplement", ID: "more-" + a.Task, Challenge: "original",
		Task: a.Task, Answer: a.ID, Question: a.Question, Version: a.Version}
}

func TestSupplementOriginalOrder(t *testing.T) {
	for _, agent := range []bool{false, true} {
		t.Run(fmt.Sprintf("agent=%t", agent), func(t *testing.T) {
			root := temp(t)
			send := seriesFixture(t, root, 2, agent)
			task := Command{Op: "task", ID: "first", Challenge: "start"}
			for i, file := range []string{"sample.json", "sample-2.json"} {
				web := []int{701, 2203}[i]
				a := askOrder(t, root, send, task, file, web, agent)
				c := supplementFor(a)
				r := send(a)
				if agent {
					if r.Answer != a || r.CanSupplement || r.Result != nil || send(c).Problem == "" {
						t.Fatalf("pending answer allowed supplement: %+v", r)
					}
					check(t, os.WriteFile(filepath.Join(root, "release-"+a.ID), nil, 0600))
					until(t, func() bool { r = send(Command{Op: "wait"}); return r.Result != nil })
					if i == 1 {
						until(t, func() bool { _, err := os.Stat(filepath.Join(root, "eof")); return err == nil })
					}
				}
				if r.Answer != a || !r.CanSupplement || r.Result == nil || *r.Result != (Result{Code: "A0404"}) ||
					r.Supplement != (Command{}) || r.SupplementResult != nil || r.Problem != "" {
					t.Fatalf("missing successful code result or capability: %+v", r)
				}
				injectSample(t, root, file, 999999)
				want := Result{Code: "A0404", Web: web, Store: 985, Difference: []int{284, 1218}[i]}
				r.Supplement, r.SupplementResult = c, &want
				for _, op := range []Command{c, {Op: "query"}, {Op: "wait"}} {
					if got := send(op); !reflect.DeepEqual(got, r) {
						t.Fatalf("%s changed the original answer or used another order: %+v result %+v", op.Op, got, got.SupplementResult)
					}
				}
				task = Command{Op: "task", ID: "second", Task: task.ID, Challenge: "next", AfterSupplement: c.ID}
			}
			if agent {
				inputs, err := os.ReadFile(filepath.Join(root, "inputs"))
				check(t, err)
				if strings.Count(string(inputs), "\n") != 4 || strings.Contains(string(inputs), "more-") {
					t.Fatalf("unexpected Agent inputs: %s", inputs)
				}
			}
			commits, err := os.ReadFile(filepath.Join(root, "committed.jsonl"))
			check(t, err)
			if bytes.Count(commits, []byte("\n")) != 6 || bytes.Count(commits, []byte(`"kind":"supplement"`)) != 2 {
				t.Fatalf("unexpected durable receipts: %s", commits)
			}
		})
	}
}

func TestSupplementScope(t *testing.T) {
	root := temp(t)
	send := seriesFixture(t, root, 2, false)
	reject := func(c Command) {
		t.Helper()
		query := Command{Op: "query"}
		before := send(query)
		if r := send(c); r.Problem == "" || !reflect.DeepEqual(before, send(query)) {
			t.Fatalf("accepted or altered state for %+v: %+v", c, r)
		}
	}
	task := Command{Op: "task", ID: "one", Challenge: "start"}
	a := askOrder(t, root, send, task, "sample.json", 888, false)
	bad := a
	bad.Answer = "hint"
	reject(bad)
	bad.Answer, bad.AfterSupplement = "", "hint"
	reject(bad)
	c := supplementFor(a)
	reject(c)
	if !send(a).CanSupplement {
		t.Fatal("confirmed code result has no capability")
	}
	for _, change := range []func(*Command){
		func(c *Command) { c.ID = a.Task },
		func(c *Command) { c.ID = a.ID },
		func(c *Command) { c.Challenge = "" },
		func(c *Command) { c.Task = "other" },
		func(c *Command) { c.Question = "other" },
		func(c *Command) { c.Version++ },
		func(c *Command) { c.Answer = "" },
		func(c *Command) { c.Answer = "other" },
		func(c *Command) { c.Choice = "sources" },
		func(c *Command) { c.AfterSupplement = "other" },
	} {
		bad := c
		change(&bad)
		reject(bad)
	}
	if r := send(c); r.Supplement != c || r.SupplementResult == nil {
		t.Fatalf("missing supplement: %+v", r)
	}
	reject(c)
	c.ID = "again"
	reject(c)
	next := Command{Op: "task", ID: "two", Challenge: "next", Task: a.Task}
	reject(next)
	next.AfterSupplement = "other"
	reject(next)
	next.AfterSupplement = supplementFor(a).ID
	bad = next
	bad.ID = next.AfterSupplement
	reject(bad)
	bad = next
	bad.Answer = a.ID
	reject(bad)
	b := askOrder(t, root, send, next, "sample-2.json", 700, false)
	b.Choice = "sources"
	if r := send(b); r.CanSupplement || r.Result == nil || r.Result.Difference != 285 {
		t.Fatalf("unexpected sources result %+v", r)
	}
	reject(c)
	reject(supplementFor(b))
}

func TestSupplementLostReply(t *testing.T) {
	root := temp(t)
	socket, _ := hcFixture(t, root)
	startMember(t, root)
	pin, err := Pin(t.Context(), root, socket, "t1b")
	check(t, err)
	send := func(c Command) Report { return exchange(t, root, pin, c, false) }
	a := askOrder(t, root, send, Command{Op: "task", ID: "one", Challenge: "start"}, "sample.json", 700, false)
	want := send(a)
	c := supplementFor(a)
	want.Supplement = c
	want.SupplementResult = &Result{Code: "A0404", Web: 700, Store: 985, Difference: 285}
	exchange(t, root, pin, c, true)
	until(t, func() bool { return reflect.DeepEqual(send(Command{Op: "query"}), want) })
	if send(c).Problem == "" || !reflect.DeepEqual(send(Command{Op: "wait"}), want) {
		t.Fatal("lost reply caused reprocessing or changed the original result")
	}
	type event struct {
		Kind, ID, Question string
		PID, Round         int
		AtNs, NS           int64
		Result
	}
	read := func(name string, count int) []event {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(root, name))
		check(t, err)
		var rows []event
		dec := json.NewDecoder(bytes.NewReader(b))
		for dec.More() {
			var row event
			check(t, dec.Decode(&row))
			rows = append(rows, row)
		}
		if len(rows) != count {
			t.Fatalf("unexpected %s: %s", name, b)
		}
		return rows
	}
	rows := read("member.jsonl", 7)
	commit := read("committed.jsonl", 3)[2]
	if commit.Kind != c.Op || commit.ID != c.ID || commit.Round != 1 ||
		rows[4].AtNs >= commit.NS || rows[5].AtNs <= commit.NS {
		t.Fatalf("commit outside the original receipt and result: %+v, %+v", commit, rows)
	}
	for i, kind := range []string{"supplement", "supplement_result", "supplement"} {
		r := rows[4+i]
		data := Result{Code: "A0404"}
		if kind == "supplement_result" {
			data = *want.SupplementResult
		}
		if r.Kind != kind || r.ID != c.ID || r.Round != 1 || r.PID != pin.PID || r.Question != a.Question || r.Result != data {
			t.Fatalf("bad receipt or result: %+v", r)
		}
	}
}

func TestSupplementCompetesWithNextTask(t *testing.T) {
	root := temp(t)
	send := seriesFixture(t, root, 2, false)
	pin, err := Pin(t.Context(), root, filepath.Join(root, "hc.sock"), "t1b")
	check(t, err)
	a := askOrder(t, root, send, Command{Op: "task", ID: "one", Challenge: "start"}, "sample.json", 700, false)
	if !send(a).CanSupplement {
		t.Fatal("missing code result")
	}
	next := Command{Op: "task", ID: "two", Task: a.Task, Challenge: "next"}
	extra := supplementFor(a)
	var reports [2]Report
	t.Run("deliver", func(t *testing.T) {
		for i, c := range []Command{next, extra} {
			link, err := Connect(t.Context(), root, pin)
			check(t, err)
			t.Run(c.Op, func(t *testing.T) {
				defer link.Close()
				t.Parallel()
				check(t, link.Send(c))
				r, err := link.Read()
				check(t, err)
				reports[i] = r
			})
		}
	})
	r := send(Command{Op: "query"})
	if (reports[0].Problem == "") == (reports[1].Problem == "") ||
		(r.Task == next) != (reports[0].Problem == "") || (r.Supplement == extra) != (reports[1].Problem == "") {
		t.Fatalf("expected one winner: %+v, current %+v", reports, r)
	}
	commits, err := os.ReadFile(filepath.Join(root, "committed.jsonl"))
	check(t, err)
	if bytes.Count(commits, []byte("\n")) != 3 {
		t.Fatalf("unexpected receipts: %s", commits)
	}
}

func TestSupplementAgentStopped(t *testing.T) {
	for _, fault := range []string{"mismatch", "early-exit", "failed-final-exit"} {
		t.Run(fault, func(t *testing.T) {
			root := temp(t)
			limit := 2
			if fault == "failed-final-exit" {
				limit = 1
			}
			send := seriesFixture(t, root, limit, true)
			a := askOrder(t, root, send, Command{Op: "task", ID: "one", Challenge: "start"}, "sample.json", 777, true)
			if fault == "mismatch" {
				check(t, os.WriteFile(filepath.Join(root, "mismatch"), []byte("nonce"), 0600))
			} else {
				check(t, os.WriteFile(filepath.Join(root, "exit-"+a.ID), []byte("1"), 0600))
			}
			if send(a).Answer != a {
				t.Fatal("missing pending answer")
			}
			check(t, os.WriteFile(filepath.Join(root, "release-"+a.ID), nil, 0600))
			var stopped Report
			until(t, func() bool { stopped = send(Command{Op: "query"}); return stopped.Problem != "" })
			if (stopped.Result == nil) != (fault == "mismatch") || (stopped.Result != nil) != stopped.CanSupplement ||
				!reflect.DeepEqual(send(supplementFor(a)), stopped) {
				t.Fatalf("interrupted agent resumed or lost original status: %+v", stopped)
			}
			data, err := os.ReadFile(filepath.Join(root, "committed.jsonl"))
			check(t, err)
			if bytes.Count(data, []byte("\n")) != 2 {
				t.Fatalf("extra receipt: %s", data)
			}
		})
	}
}
