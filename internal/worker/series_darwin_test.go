package worker

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestDurableReceiptClock(t *testing.T) {
	root := temp(t)
	socket, _ := hcFixture(t, root)
	startMember(t, root)
	pin, err := Pin(t.Context(), root, socket, "t1b")
	check(t, err)
	task := Command{Op: "task", ID: "first", Challenge: "original"}
	var before, after unix.Timespec
	check(t, unix.ClockGettime(unix.CLOCK_UPTIME_RAW, &before))
	r := exchange(t, root, pin, task, false)
	check(t, unix.ClockGettime(unix.CLOCK_UPTIME_RAW, &after))
	if r.Task != task || r.Problem != "" {
		t.Fatalf("no receipt %+v", r)
	}
	var event struct {
		Round int
		AtNs  int64
	}
	var commit struct {
		Kind, ID string
		Round    int
		NS       int64
	}
	for name, row := range map[string]any{"member.jsonl": &event, "committed.jsonl": &commit} {
		data, err := os.ReadFile(filepath.Join(root, name))
		check(t, err)
		check(t, json.Unmarshal(data, row))
	}
	if event.Round != 1 || commit.Round != 1 || commit.Kind != "task" || commit.ID != task.ID ||
		event.AtNs < before.Nano() || commit.NS <= event.AtNs || after.Nano() < commit.NS {
		t.Fatalf("outside receipt interval %+v %+v", event, commit)
	}
}

func TestPinnedSeriesLimits(t *testing.T) {
	for _, tt := range []struct {
		boot  string
		limit int
		real  bool
	}{
		{"OPAQUE", 1, false}, {"rounds-v1:100:fixed:ABC", 100, false},
		{"rounds-v1:3:agent:ABC", 3, true}, {"rounds-v2:1:fixed:ABC", 0, false},
		{"rounds-v1:4:agent:ABC", 0, false}, {"rounds-v1:101:fixed:ABC", 0, false},
		{"rounds-v1:0:fixed:ABC", 0, false}, {"rounds-v1:1:unknown:ABC", 0, false},
		{"live-v1:1:agent:ABC", 1, true}, {"live-v1:12:agent:ABC", 12, true},
		{"live-v1:13:agent:ABC", 0, false}, {"live-v1:100:fixed:ABC", 100, false},
		{"live-v1:101:fixed:ABC", 0, false}, {"live-v1:0:agent:ABC", 0, false},
		{"live-v1:03:agent:ABC", 0, false}, {"live-v1:3:agent:", 0, false},
		{"live-v1:3:other:ABC", 0, false}, {"live-v2:3:agent:ABC", 0, false},
	} {
		target := Target{Boot: tt.boot}
		if n, real := target.Limits(); n != tt.limit || real != tt.real {
			t.Errorf("boot %q yielded %d, %t", tt.boot, n, real)
		}
		if target.CanWait() != (tt.limit > 0 && strings.HasPrefix(tt.boot, "live-v1:")) {
			t.Errorf("incorrect wait capability for %q", tt.boot)
		}
	}
	root := temp(t)
	for _, tc := range []struct {
		n    int
		args []string
	}{{0, nil}, {101, nil}, {4, []string{}}, {13, []string{}}, {1, []string{"runtime", "/script", "/model"}}} {
		if err := runSeries(t.Context(), root, tc.n, tc.args); err == nil {
			t.Errorf("invalid launch %+v", tc)
		}
	}
}

// The marker files control a local test process. No model or hc is started.
const fakeAgent = `
import json, os, sys, time
from pathlib import Path
root = Path(sys.argv[1])
assert Path.cwd() == root == Path.home() and Path(sys.argv[2]) == root / "weights"
assert "BRIDGE_UNRELATED" not in os.environ
assert len(sys.argv) == 4 and 1 <= int(sys.argv[3]) <= 12
Path("budget").write_text(sys.argv[3])
if Path("stop-before-input").exists():
    while not Path("stop-now").exists():
        time.sleep(.01)
    sys.exit(1)
seen = set()
for line in sys.stdin:
    x = json.loads(line)
    assert set(x) == {"op","id","nonce","choice","code","web","store"}
    assert len(x["nonce"]) == 4 and x["nonce"].isdigit() and x["nonce"] not in seen
    seen.add(x["nonce"])
    with open("inputs", "a") as f:
        f.write(str(os.getpid()) + " " + x["id"] + " " + str(x["web"]) + " " + x["choice"] + "\n")
    while not Path("release-" + x["id"]).exists():
        time.sleep(.01)
    result = {"nonce": x["nonce"], "code": x["code"], "action": x["choice"] or "ask"}
    if Path("mismatch").exists():
        result[Path("mismatch").read_text()] = "code" if x["op"] == "answer" else "bad"
    print(json.dumps(result), flush=True)
    marker = Path("exit-" + x["id"])
    if marker.exists():
        Path("leaving").touch()
        sys.exit(int(marker.read_text()))
Path("eof").touch()
`

func seriesFixture(t *testing.T, root string, n int, model bool) func(Command) Report {
	t.Helper()
	socket, _ := hcFixture(t, root)
	var args []string
	if model {
		t.Setenv("BRIDGE_UNRELATED", "not-for-agent")
		script := filepath.Join(root, "reader.py")
		check(t, os.WriteFile(script, []byte(fakeAgent), 0600))
		args = []string{"/usr/bin/python3", script, filepath.Join(root, "weights")}
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- runSeries(ctx, root, n, args) }()
	t.Cleanup(func() { cancel(); check(t, <-done) })
	until(t, func() bool {
		_, err := os.Lstat(filepath.Join(root, "member.sock"))
		return err == nil
	})
	pin, err := Pin(t.Context(), root, socket, "t1b")
	check(t, err)
	if limit, real := pin.Limits(); limit != n || real != model || !strings.HasPrefix(pin.Boot, "live-v1:") {
		t.Fatalf("incorrect pinned limits: %+v", pin)
	}
	return func(c Command) Report { return exchange(t, root, pin, c, false) }
}

func injectSample(t *testing.T, root, filename string, web int) {
	t.Helper()
	tmp := filepath.Join(root, "incoming")
	check(t, os.WriteFile(tmp, []byte(fmt.Sprintf(`{"code":"A0404","web":%d,"store":985}`, web)), 0600))
	check(t, os.Rename(tmp, filepath.Join(root, filename)))
}

func TestSequentialMember(t *testing.T) {
	for _, model := range []bool{false, true} {
		t.Run(fmt.Sprintf("agent=%t", model), func(t *testing.T) {
			root := temp(t)
			send := seriesFixture(t, root, 3, model)
			query := func() Report { return send(Command{Op: "query"}) }
			task := func(id, previous string) Command {
				return Command{Op: "task", ID: id, Challenge: "original-" + id, Task: previous}
			}
			var prior Report
			var pid string
			var expectedInputs []string
			release := func(c Command, web int) {
				if !model {
					return
				}
				var inputs string
				until(t, func() bool {
					b, _ := os.ReadFile(filepath.Join(root, "inputs"))
					inputs = string(b)
					return strings.Count(inputs, "\n") > len(expectedInputs)
				})
				if pid == "" {
					pid, _, _ = strings.Cut(inputs, " ")
				}
				expectedInputs = append(expectedInputs, fmt.Sprintf("%s %s %d %s\n", pid, c.ID, web, c.Choice))
				if inputs != strings.Join(expectedInputs, "") {
					t.Fatalf("unexpected processing %q", inputs)
				}
				if r := query(); r.Problem != "" || (c.Op == "task" && r.Question != "") ||
					(c.Op == "answer" && (r.Answer != c || r.Result != nil)) {
					t.Fatalf("premature report %+v", r)
				}
				check(t, os.WriteFile(filepath.Join(root, "release-"+c.ID), nil, 0600))
			}
			for i, file := range []string{"sample.json", "sample-2.json", "sample-3.json"} {
				current := task(fmt.Sprintf("task-%d", i), prior.Task.ID)
				if i > 0 {
					for _, bad := range []Command{task("stale-click", ""), task("task-0", prior.Task.ID), task("answer-0", prior.Task.ID)} {
						if send(bad).Problem == "" || query().Task != prior.Task {
							t.Fatal("stale click or reused ID admitted")
						}
					}
				}
				if got := send(current); got != (Report{Task: current}) {
					t.Fatalf("new round carried previous state %+v", got)
				}
				if send(task("premature", current.ID)).Problem == "" {
					t.Fatal("next task accepted without a result")
				}
				web := 210 + 31*i
				injectSample(t, root, file, web)
				release(current, web)
				var q Report
				until(t, func() bool { q = query(); return q.Question != "" })
				if q.Question == prior.Question || q.Code != "A0404" || q.Version != 1 {
					t.Fatalf("question %+v", q)
				}
				choice := []string{"sources", "code", "sources"}[i]
				answer := Command{Op: "answer", ID: fmt.Sprintf("answer-%d", i), Challenge: "reply", Task: current.ID,
					Question: q.Question, Version: 1, Choice: choice}
				if i > 0 {
					stale := prior.Answer
					stale.ID = "new-id"
					reused := answer
					reused.ID = "answer-0"
					if send(stale).Problem == "" || send(reused).Problem == "" || query().Answer != (Command{}) {
						t.Fatal("old answer affected new round")
					}
				}
				if got := send(answer); got.Problem != "" || got.Answer != answer {
					t.Fatalf("answer receipt %+v", got)
				}
				release(answer, web)
				until(t, func() bool { prior = query(); return prior.Result != nil })
				want := Result{Code: "A0404"}
				if choice == "sources" {
					want.Web, want.Store, want.Difference = web, 985, 985-web
				}
				if prior.Answer != answer || *prior.Result != want {
					t.Fatalf("expected %+v, received %+v", want, prior)
				}
			}
			if send(task("over-limit", prior.Task.ID)).Problem == "" || query().Task != prior.Task {
				t.Fatal("review limit bypassed")
			}
			if model {
				until(t, func() bool { _, err := os.Stat(filepath.Join(root, "eof")); return err == nil })
			}
			b, err := os.ReadFile(filepath.Join(root, "committed.jsonl"))
			check(t, err)
			if strings.Count(string(b), "\n") != 6 {
				t.Fatalf("unexpected receipts %s", b)
			}
		})
	}
}

func TestBadAgentReplyStopsSeries(t *testing.T) {
	for _, field := range []string{"nonce", "code", "action"} {
		t.Run(field, func(t *testing.T) {
			root := temp(t)
			send := seriesFixture(t, root, 2, true)
			query := func() Report { return send(Command{Op: "query"}) }
			task := Command{Op: "task", ID: "one", Challenge: "original"}
			if r := send(task); r.Task != task {
				t.Fatal("task missing")
			}
			injectSample(t, root, "sample.json", 701)
			bad := filepath.Join(root, "mismatch")
			if field != "action" {
				check(t, os.WriteFile(bad, []byte(field), 0600))
			}
			check(t, os.WriteFile(filepath.Join(root, "release-one"), nil, 0600))
			if field == "action" {
				var q Report
				until(t, func() bool { q = query(); return q.Question != "" })
				check(t, os.WriteFile(bad, []byte(field), 0600))
				c := Command{Op: "answer", ID: "two", Challenge: "reply", Task: task.ID, Question: q.Question,
					Version: 1, Choice: "sources"}
				if r := send(c); r.Answer != c {
					t.Fatalf("missing answer receipt %+v", r)
				}
				check(t, os.WriteFile(filepath.Join(root, "release-two"), nil, 0600))
			}
			until(t, func() bool { _, err := os.Stat(filepath.Join(root, "eof")); return err == nil })
			r := query()
			if r.Problem == "" || r.Result != nil || (field != "action" && r.Question != "") ||
				r.Task != task || send(Command{Op: "task", ID: "new", Challenge: "new", Task: task.ID}) != r {
				t.Fatalf("invalid response completed or released the task %+v", r)
			}
		})
	}
}

func TestAgentExitsAfterValidReply(t *testing.T) {
	for _, tc := range []struct {
		exitAfter string
		status    string
		limit     int
	}{
		{"task", "0", 2},
		{"answer", "1", 2},
		{"answer", "0", 1},
	} {
		t.Run(tc.exitAfter+"-"+tc.status, func(t *testing.T) {
			root := temp(t)
			send := seriesFixture(t, root, tc.limit, true)
			query := func() Report { return send(Command{Op: "query"}) }
			check(t, os.WriteFile(filepath.Join(root, "exit-"+tc.exitAfter), []byte(tc.status), 0600))
			task := Command{Op: "task", ID: "task", Challenge: "start"}
			if send(task).Task != task {
				t.Fatal("missing task")
			}
			injectSample(t, root, "sample.json", 701)
			check(t, os.WriteFile(filepath.Join(root, "release-task"), nil, 0600))
			var r Report
			until(t, func() bool { r = query(); return r.Question != "" })
			next := Command{Op: "answer", ID: "answer", Task: task.ID, Version: 1, Question: r.Question, Challenge: "reply", Choice: "sources"}
			receipts := 1
			if tc.exitAfter == "answer" {
				if send(next).Answer != next {
					t.Fatal("missing answer")
				}
				check(t, os.WriteFile(filepath.Join(root, "release-answer"), nil, 0600))
				until(t, func() bool { r = query(); return r.Result != nil })
				if r.Result.Difference != 284 {
					t.Fatalf("wrong result %+v", r)
				}
				next = Command{Op: "task", ID: "later", Task: task.ID, Challenge: "next"}
				receipts++
			}
			until(t, func() bool { _, err := os.Stat(filepath.Join(root, "leaving")); return err == nil })
			end := time.Now().Add(time.Second)
			for r = query(); r.Problem == "" && time.Now().Before(end); r = query() {
				time.Sleep(10 * time.Millisecond)
			}
			if tc.limit == 1 {
				if r.Problem != "" || r.Result == nil {
					t.Fatalf("lost final reply %+v", r)
				}
				return
			}
			if r.Problem == "" {
				t.Fatalf("query reports healthy after agent exit: %+v", r)
			}
			if !reflect.DeepEqual(send(next), r) {
				t.Fatal("new receipt after early exit")
			}
			b, err := os.ReadFile(filepath.Join(root, "committed.jsonl"))
			check(t, err)
			if strings.Count(string(b), "\n") != receipts {
				t.Fatalf("extra receipt %s", b)
			}
		})
	}
}
