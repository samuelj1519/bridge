package worker

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func temp(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/private/tmp", "bridge-member-")
	check(t, err)
	t.Cleanup(func() { check(t, os.RemoveAll(dir)) })
	return dir
}

func until(t *testing.T, ok func() bool) {
	t.Helper()
	until := time.Now().Add(2 * time.Second)
	for !ok() {
		if time.Now().After(until) {
			t.Fatal("member did not reach expected state")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func startMember(t *testing.T, root string) func() {
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- run(ctx, root) }()
	stop := sync.OnceFunc(func() { cancel(); check(t, <-done) })
	t.Cleanup(stop)
	until(t, func() bool {
		_, err := os.Lstat(filepath.Join(root, "member.sock"))
		return err == nil
	})
	return stop
}

// The test listener speaks only hc's two read-only RPCs, over a real Unix socket.
func hcFixture(t *testing.T, root string) (string, *atomic.Value) {
	socket := filepath.Join(root, "hc.sock")
	ln, err := net.Listen("unix", socket)
	check(t, err)
	var mode atomic.Value
	mode.Store("")
	done := make(chan struct{})
	t.Cleanup(func() { ln.Close(); <-done })
	go func() {
		defer close(done)
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			serveHC(t, conn, mode.Swap("").(string))
			conn.Close()
		}
	}()
	return socket, &mode
}

func serveHC(t *testing.T, c net.Conn, mode string) {
	dec := json.NewDecoder(c)
	for i, method := range []string{"server.status", "terminal.get", "server.status"} {
		var req struct {
			ID              int
			JSONRPC, Method string
			Params          map[string]string
		}
		if dec.Decode(&req) != nil {
			return
		}
		if req.ID != i+1 || req.Method != method || req.JSONRPC != "2.0" || (i == 1 && req.Params["terminal"] != "t1b") {
			t.Errorf("unexpected manager request %+v", req)
			return
		}
		server := map[string]any{"core": map[string]string{"id": "core"}, "version": "0.1.23", "pid": os.Getpid()}
		terminal := map[string]any{"pid": os.Getpid(), "address": "t1b", "state": "live", "created_ms": 42, "foreground": map[string]int{"pid": os.Getpid()}}
		switch mode {
		case "replaced":
			if i == 2 {
				server["core"] = map[string]string{"id": "next"}
			}
		case "new-core":
			server["core"] = map[string]string{"id": "next"}
		case "new-terminal":
			terminal["created_ms"] = 43
		case "other-member":
			terminal["pid"] = os.Getpid() + 1
			terminal["foreground"] = map[string]int{"pid": os.Getpid() + 1}
		case "old-version":
			server["version"] = "0.1.22"
		case "bad-pid":
			server["pid"] = os.Getpid() + 1
		case "no-foreground":
			delete(terminal, "foreground")
		case "other-foreground":
			terminal["foreground"] = map[string]int{"pid": os.Getpid() + 1}
		case "finished":
			terminal["state"] = "finished"
		case "wrong-address":
			terminal["address"] = "t1c"
		case "bad-id":
			req.ID++
		case "bad-wire":
			_, _ = io.WriteString(c, "{}{}\n")
			return
		}
		result := server
		if i == 1 {
			result = terminal
		}
		if json.NewEncoder(c).Encode(map[string]any{"id": req.ID, "jsonrpc": "2.0", "result": result}) != nil {
			return
		}
	}
}

func TestPinAndReconnect(t *testing.T) {
	root := temp(t)
	socket, mode := hcFixture(t, root)
	stop := startMember(t, root)
	mode.Store("no-foreground")
	pin, err := Pin(t.Context(), root, socket, "t1b")
	check(t, err)
	if pin.PID != os.Getpid() || pin.Boot == "" || pin.CreatedMS != 42 {
		t.Fatalf("pin %+v", pin)
	}
	for _, fault := range []string{"replaced", "new-core", "new-terminal", "old-version", "bad-pid", "other-member", "no-foreground", "other-foreground", "finished", "wrong-address", "bad-id", "bad-wire"} {
		mode.Store(fault)
		if link, err := Connect(t.Context(), root, pin); err == nil {
			link.Close()
			t.Errorf("accepted %s", fault)
		}
	}
	mode.Store("other-member")
	if _, err := Pin(t.Context(), root, socket, "t1b"); err == nil {
		t.Fatal("mismatched Unix member peer")
	}
	// Same PID, socket, manager and address but a different member start.
	stop()
	startMember(t, root)
	if link, err := Connect(t.Context(), root, pin); err == nil {
		link.Close()
		t.Fatal("new member inherited original pin")
	}
	fresh, err := Pin(t.Context(), root, socket, "t1b")
	check(t, err)
	if fresh.Boot == pin.Boot {
		t.Fatal("boot reused")
	}
}

func exchange(t *testing.T, root string, pin Target, cmd Command, lose bool) Report {
	t.Helper()
	link, err := Connect(t.Context(), root, pin)
	check(t, err)
	defer link.Close()
	check(t, link.Send(cmd))
	if link.Send(cmd) == nil {
		t.Fatal("second send on same link")
	}
	if lose {
		return Report{}
	}
	report, err := link.Read()
	check(t, err)
	return report
}

func TestOriginalProcessKeepsQuestionAndResult(t *testing.T) {
	for _, choice := range []string{"sources", "code"} {
		t.Run(choice, func(t *testing.T) {
			root := temp(t)
			socket, _ := hcFixture(t, root)
			startMember(t, root)
			pin, err := Pin(t.Context(), root, socket, "t1b")
			check(t, err)
			query := func() Report { return exchange(t, root, pin, Command{Op: "query"}, false) }
			if query() != (Report{}) {
				t.Fatal("received before task")
			}
			task := Command{Op: "task", ID: "task-id", Challenge: "original"}
			exchange(t, root, pin, task, true)
			until(t, func() bool { return query().Task == task })
			logPath := filepath.Join(root, "member.jsonl")
			samplePath := filepath.Join(root, "sample.json")
			check(t, os.WriteFile(samplePath+".new", []byte(`{"code":"A4957","web":744,"store":1413}`), 0600))
			check(t, os.Rename(samplePath+".new", samplePath))
			// Wait without querying. The worker must produce the question on its own.
			until(t, func() bool { b, _ := os.ReadFile(logPath); return strings.Contains(string(b), `"kind":"question"`) })
			q := query()
			if q.Question == "" || q.Version != 1 || q.Code != "A4957" || q.Answer != (Command{}) || q.Result != nil {
				t.Fatalf("question %+v", q)
			}
			check(t, os.WriteFile(samplePath, []byte(`{"code":"A9876","web":100,"store":200}`), 0600))
			if r := exchange(t, root, pin, task, false); r.Problem == "" {
				t.Fatal("accepted duplicate task")
			}
			answer := Command{Op: "answer", ID: "answer-id", Challenge: "answer-original", Task: task.ID, Question: q.Question, Version: 1, Choice: choice}
			stale := answer
			stale.Version++
			if r := exchange(t, root, pin, stale, false); r.Problem == "" || r.Answer != (Command{}) {
				t.Fatal("stale answer")
			}
			exchange(t, root, pin, answer, true)
			until(t, func() bool { return query().Answer == answer })
			if r := exchange(t, root, pin, answer, false); r.Problem == "" {
				t.Fatal("accepted duplicate answer")
			}
			r := query()
			want := Result{Code: "A4957"}
			if choice == "sources" {
				want.Web, want.Store, want.Difference = 744, 1413, 669
			}
			if r.Task != task || r.Answer != answer || r.Question != q.Question || r.Problem != "" || r.Result == nil || *r.Result != want {
				t.Fatalf("result %+v, report %+v", r.Result, r)
			}
			log, err := os.Open(logPath)
			check(t, err)
			defer log.Close()
			dec := json.NewDecoder(log)
			var got []string
			for dec.More() {
				var event struct {
					Kind, ID, Choice, Question string
					PID                        int
					T                          int64
					Result
				}
				check(t, dec.Decode(&event))
				if event.PID != pin.PID || event.T <= 0 || (event.Kind == "result" && (event.ID != answer.ID || event.Question != q.Question || event.Choice != choice || event.Result != want)) {
					t.Fatalf("event %+v", event)
				}
				got = append(got, event.Kind)
			}
			if !reflect.DeepEqual(got, []string{"task", "question", "task", "answer", "answer", "result", "answer"}) {
				t.Fatalf("unexpected trace %v", got)
			}
		})
	}
}

func TestSampleBoundaries(t *testing.T) {
	root := temp(t)
	path := filepath.Join(root, "sample.json")
	for _, body := range []string{
		`{"code":"A123","web":10,"store":20}`, `{"code":"A1234","web":0,"store":10}`,
		`{"code":"A1234","web":10,"store":1000000}`, `{"code":"A1234","web":1,"store":1}`,
		`{"code":"A1234","web":10,"store":20,"other":0}`, `{"code":"A1234","web":10,"store":20}{}`,
		`{"code":"A1234","web":10,"store":20}` + strings.Repeat(" ", 512),
	} {
		check(t, os.WriteFile(path, []byte(body), 0600))
		if _, err := readSample(root); err == nil {
			t.Fatal("accepted invalid sample", body)
		}
	}
	check(t, os.WriteFile(path, []byte(`{"code":"A0000","web":999999,"store":1}`), 0600))
	result, err := readSample(root)
	check(t, err)
	if result.Difference != 999998 {
		t.Fatal(result)
	}
	check(t, os.Rename(path, path+".source"))
	check(t, os.Symlink(path+".source", path))
	if _, err := readSample(root); err == nil {
		t.Fatal("accepted symlink")
	}
	check(t, os.Remove(path))
	check(t, os.Link(path+".source", path))
	if _, err := readSample(root); err == nil {
		t.Fatal("accepted hardlink")
	}
	check(t, os.Remove(path))
	check(t, syscall.Mkfifo(path, 0600))
	if _, err := readSample(root); err == nil {
		t.Fatal("accepted pipe")
	}
}

func TestPrivateMemberAndAddress(t *testing.T) {
	for _, addr := range []string{"t1", "t9z", "t10", "t2b5"} {
		if !validAddress(addr) {
			t.Fatal(addr)
		}
	}
	for _, addr := range []string{"", "t", "t0", "t01", "t1l", "t1a", "t1/", "t9zzzzzzzz", "other/t1"} {
		if validAddress(addr) {
			t.Fatal(addr)
		}
	}
	if err := Run("relative"); err == nil {
		t.Fatal("accepted relative root")
	}
	root := temp(t)
	check(t, os.Chmod(root, 0755))
	if err := Run(root); err == nil {
		t.Fatal("accepted open member directory")
	}
}

func TestConcurrentChoicesApplyOneOriginalAnswer(t *testing.T) {
	root := temp(t)
	socket, _ := hcFixture(t, root)
	startMember(t, root)
	pin, err := Pin(t.Context(), root, socket, "t1b")
	check(t, err)
	task := Command{Op: "task", ID: "review", Challenge: "challenge"}
	_ = exchange(t, root, pin, task, false)
	check(t, os.WriteFile(filepath.Join(root, "incoming"), []byte(`{"code":"A0010","web":101,"store":13}`), 0600))
	check(t, os.Rename(filepath.Join(root, "incoming"), filepath.Join(root, "sample.json")))
	query := func() Report { return exchange(t, root, pin, Command{Op: "query"}, false) }
	var q Report
	until(t, func() bool { q = query(); return q.Question != "" })
	answers := []Command{
		{Op: "answer", ID: "id-a", Task: task.ID, Challenge: "a", Question: q.Question, Version: 1, Choice: "sources"},
		{Op: "answer", ID: "id-b", Task: task.ID, Challenge: "b", Question: q.Question, Version: 1, Choice: "code"},
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	reports := make([]Report, len(answers))
	for i, answer := range answers {
		link, err := Connect(t.Context(), root, pin)
		check(t, err)
		wg.Go(func() {
			defer link.Close()
			<-start
			if err := link.Send(answer); err != nil {
				t.Error(err)
				return
			}
			r, err := link.Read()
			if err != nil {
				t.Error(err)
				return
			}
			reports[i] = r
		})
	}
	close(start)
	wg.Wait()
	current := query()
	if (reports[0].Problem == "") == (reports[1].Problem == "") || current.Result == nil || current.Problem != "" {
		t.Fatalf("reports %+v, current %+v", reports, current)
	}
	for i, r := range reports {
		if r.Problem == "" && (answers[i] != current.Answer || !reflect.DeepEqual(r, current)) {
			t.Fatalf("accepted choice replaced: %+v, current %+v", r, current)
		}
	}
	b, err := os.ReadFile(filepath.Join(root, "member.jsonl"))
	check(t, err)
	if strings.Count(string(b), `"kind":"answer"`) != 2 || strings.Count(string(b), `"kind":"result"`) != 1 {
		t.Fatalf("unexpected observation %s", b)
	}
}

func TestInvalidSampleAndPureQuery(t *testing.T) {
	root := temp(t)
	socket, _ := hcFixture(t, root)
	startMember(t, root)
	pin, err := Pin(t.Context(), root, socket, "t1b")
	check(t, err)
	b, err := json.Marshal(Command{Op: "query"})
	check(t, err)
	if string(b) != `{"Op":"query"}` {
		t.Fatalf("unexpected query body %s", b)
	}
	link, err := Connect(t.Context(), root, pin)
	check(t, err)
	if err := link.Send(Command{Op: "query", Challenge: "expected"}); err == nil {
		t.Fatal("allowed query to supply its own evidence")
	}
	link.Close()
	task := Command{Op: "task", ID: "review", Challenge: "initial"}
	_ = exchange(t, root, pin, task, false)
	path := filepath.Join(root, "sample.json")
	check(t, os.WriteFile(path, []byte("invalid"), 0600))
	query := func() Report { return exchange(t, root, pin, Command{Op: "query"}, false) }
	until(t, func() bool { return query().Problem != "" })
	check(t, os.WriteFile(path, []byte(`{"code":"A1234","web":10,"store":20}`), 0600))
	if r := query(); r.Problem == "" || r.Task != task || r.Question != "" || r.Result != nil {
		t.Fatalf("new sample silently substituted %+v", r)
	}
}
