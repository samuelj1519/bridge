package worker

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type reviewer struct {
	mu        sync.Mutex
	log       *os.File
	committed *json.Encoder
	report    Report
	sample    Result
	round     int
	limit     int
	seen      map[string]bool
	agent     *agentProcess
	next      chan review
	pending   chan struct{}
}

type review struct {
	cmd    Command
	round  int
	sample Result
}

func Run(root string) error {
	return RunSeries(root, 1, nil)
}

func RunSeries(root string, limit int, agent []string) error {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer cancel()
	return runSeries(ctx, root, limit, agent)
}

func run(ctx context.Context, root string) error {
	return runSeries(ctx, root, 1, nil)
}

func runSeries(ctx context.Context, root string, limit int, agent []string) error {
	version := liveVersion(limit, agent != nil)
	if version == "" {
		return errors.New("invalid member review limit")
	}
	if !privateDir(root) {
		return errors.New("member needs an absolute private directory")
	}
	log, err := openRegular(root, "member.jsonl", os.O_WRONLY|os.O_CREATE|os.O_APPEND)
	if err != nil {
		return err
	}
	defer log.Close()
	committed, err := openRegular(root, "committed.jsonl", os.O_WRONLY|os.O_CREATE|os.O_APPEND)
	if err != nil {
		return err
	}
	defer committed.Close()
	m := &reviewer{
		log: log, committed: json.NewEncoder(committed), limit: limit,
		seen: make(map[string]bool), next: make(chan review, 1),
	}
	addr := filepath.Join(root, "member.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Net: "unix", Name: addr})
	if err != nil {
		return err
	}
	defer listener.Close()
	if err := os.Chmod(addr, 0600); err != nil {
		return err
	}

	mode := "fixed"
	if agent != nil {
		m.agent, err = startAgent(root, agent, limit)
		if err != nil {
			return err
		}
		mode = "agent"
	}
	boot := fmt.Sprintf("%s:%d:%s:%s", version, limit, mode, rand.Text())
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(ctx, func() { listener.Close() })
	defer stop()
	var wg sync.WaitGroup
	defer wg.Wait()
	defer cancel()
	wg.Go(func() { m.process(ctx, root) })
	slots := make(chan struct{}, 8)
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
			wg.Go(func() {
				defer func() { <-slots }()
				defer conn.Close()
				if _, err := peerPID(conn); err != nil || conn.SetDeadline(time.Now().Add(2*time.Second)) != nil {
					return
				}
				if json.NewEncoder(conn).Encode(boot) != nil {
					return
				}
				line, err := bufio.NewReaderSize(conn, 4096).ReadSlice('\n')
				var cmd Command
				if err != nil || decode(line, &cmd) != nil {
					return
				}
				var report Report
				if cmd.Op == "wait" {
					if decode(line, &struct{ Op string }{}) != nil {
						return
					}
					report = m.wait(ctx)
				} else {
					report = m.receive(cmd)
				}
				_ = json.NewEncoder(conn).Encode(report)
			})
		default:
			conn.Close()
		}
	}
}

func openRegular(root, name string, flags int) (*os.File, error) {
	f, err := os.OpenFile(filepath.Join(root, name), flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
	if err != nil {
		return nil, err
	}
	var st syscall.Stat_t
	if syscall.Fstat(int(f.Fd()), &st) != nil || st.Mode&syscall.S_IFMT != syscall.S_IFREG ||
		st.Nlink != 1 || st.Uid != uint32(os.Geteuid()) {
		f.Close()
		return nil, errors.New("need a regular member file without links")
	}
	return f, nil
}

var orderCode = regexp.MustCompile(`^A[0-9]{4}$`)

func readSample(root string) (Result, error) {
	return readOrder(root, "sample.json")
}

func readOrder(root, name string) (Result, error) {
	f, err := openRegular(root, name, os.O_RDONLY)
	if err != nil {
		return Result{}, err
	}
	defer f.Close()
	var data struct {
		Code  string `json:"code"`
		Web   int    `json:"web"`
		Store int    `json:"store"`
	}
	b, err := io.ReadAll(io.LimitReader(f, 513))
	if err != nil || len(b) > 512 || decode(b, &data) != nil || !orderCode.MatchString(data.Code) ||
		data.Web < 1 || data.Web > 999999 || data.Store < 1 || data.Store > 999999 || data.Web == data.Store {
		return Result{}, errors.New("invalid order sample")
	}
	diff := data.Web - data.Store
	if diff < 0 {
		diff = -diff
	}
	return Result{Code: data.Code, Web: data.Web, Store: data.Store, Difference: diff}, nil
}

const agentExited = "Agent exited early"

func waitSample(ctx context.Context, root string, round int, exited <-chan struct{}) (Result, error) {
	name := "sample.json"
	if round > 1 {
		name = fmt.Sprintf("sample-%d.json", round)
	}
	timeout := time.NewTimer(time.Hour)
	defer timeout.Stop()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return Result{}, ctx.Err()
		case <-exited:
			return Result{}, errors.New(agentExited)
		case <-timeout.C:
			return Result{}, errors.New("Timed out waiting for a sample")
		case <-tick.C:
		}
		sample, err := readOrder(root, name)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return Result{}, errors.New("Could not verify the order sample")
		}
		return sample, nil
	}
}

// A task cannot advance until its question exists. An answer cannot release
// the slot until its result exists. Neither wait holds the receipt lock.
func (m *reviewer) process(ctx context.Context, root string) {
	if m.agent != nil {
		defer m.agent.close()
	}
	for {
		var job review
		select {
		case <-ctx.Done():
			return
		case <-m.agent.done():
			m.mu.Lock()
			if m.report.Problem == "" {
				m.report.Problem = agentExited
			}
			m.completed()
			m.mu.Unlock()
			return
		case job = <-m.next:
		}
		var err error
		if job.cmd.Op == "task" {
			job.sample, err = waitSample(ctx, root, job.round, m.agent.done())
		}
		action := ""
		if err == nil && m.agent != nil {
			action, err = m.agent.choose(ctx, job)
		}
		m.mu.Lock()
		switch {
		case err != nil:
			m.report.Problem = err.Error()
		case m.report.Problem != "":
		case job.cmd.Op == "task":
			id := rand.Text()
			if m.record("question", job.round, job.cmd.ID, id, "", Result{Code: job.sample.Code}) {
				m.sample = job.sample
				m.report.Question, m.report.Code, m.report.Version = id, job.sample.Code, 1
			}
		default:
			m.finish(action)
		}
		done := m.report.Problem != "" || (m.round == m.limit && m.report.Result != nil)
		m.completed()
		m.mu.Unlock()
		if done {
			return
		}
	}
}

// The receipt and its pending work become visible under the same lock.
// There is no pending work while waiting for the user's answer.
func (m *reviewer) wait(ctx context.Context) Report {
	m.mu.Lock()
	if pending := m.pending; pending != nil && m.report.Problem == "" {
		m.mu.Unlock()
		select {
		case <-ctx.Done():
		case <-pending:
		case <-time.After(180 * time.Millisecond):
		}
		m.mu.Lock()
	}
	defer m.mu.Unlock()
	m.checkAgent()
	return m.report
}

// A pending turn can still have a valid reply buffered after exit. Once
// processed, only a successful exit after the last result is expected.
func (m *reviewer) checkAgent() {
	if m.pending != nil || m.report.Problem != "" {
		return
	}
	select {
	case <-m.agent.done():
		if m.round < m.limit || m.report.Result == nil || !m.agent.cleanExit {
			m.report.Problem = agentExited
		}
	default:
	}
}

func (m *reviewer) completed() {
	if m.pending != nil {
		close(m.pending)
		m.pending = nil
	}
}

func (m *reviewer) finish(action string) {
	a := m.report.Answer
	result := m.sample
	if action == "code" {
		result = Result{Code: m.report.Code}
	}
	if m.record("result", m.round, a.ID, a.Question, action, result) {
		m.report.Result = &result
		m.report.CanSupplement = action == "code"
	}
}

func uptimeNS() (int64, error) {
	var now unix.Timespec
	err := unix.ClockGettime(unix.CLOCK_UPTIME_RAW, &now)
	return now.Nano(), err
}

func (m *reviewer) record(kind string, round int, id, question, choice string, data Result) bool {
	ns, err := uptimeNS()
	if err == nil {
		err = json.NewEncoder(m.log).Encode(map[string]any{
			"kind": kind, "round": round, "atNs": ns, "t": time.Now().UnixMilli(), "pid": os.Getpid(),
			"id": id, "question": question, "code": data.Code, "choice": choice,
			"web": data.Web, "store": data.Store, "difference": data.Difference,
		})
	}
	if err != nil {
		m.report.Problem = RecordFailure
	}
	return err == nil
}

func (m *reviewer) commit(c Command, round int) error {
	if err := m.log.Sync(); err != nil {
		return err
	}
	ns, err := uptimeNS()
	if err != nil {
		return err
	}
	return m.committed.Encode(map[string]any{"id": c.ID, "kind": c.Op, "round": round, "ns": ns})
}

func (m *reviewer) accepts(c Command) bool {
	if c.ID == "" || c.Challenge == "" || len(c.ID) > 128 || len(c.Challenge) > 128 || m.seen[c.ID] {
		return false
	}
	r := m.report
	switch c.Op {
	case "task":
		return m.round < m.limit && (m.round == 0 || r.Result != nil) &&
			(r.Supplement.ID == "" || r.SupplementResult != nil) &&
			c == (Command{Op: "task", ID: c.ID, Challenge: c.Challenge, Task: r.Task.ID, AfterSupplement: r.Supplement.ID})
	case "answer":
		return r.Answer == (Command{}) && r.Question != "" && (c.Choice == "sources" || c.Choice == "code") &&
			c == (Command{Op: "answer", ID: c.ID, Challenge: c.Challenge, Task: r.Task.ID,
				Question: r.Question, Version: r.Version, Choice: c.Choice})
	case "supplement":
		return r.CanSupplement && r.Supplement == (Command{}) &&
			c == (Command{Op: "supplement", ID: c.ID, Challenge: c.Challenge, Task: r.Task.ID,
				Question: r.Question, Version: r.Version, Answer: r.Answer.ID})
	}
	return false
}

// Record even rejected deliveries so duplicates remain observable.
func (m *reviewer) receive(c Command) Report {
	m.mu.Lock()
	defer m.mu.Unlock()
	round, code := m.round, m.report.Code
	if c.Op == "task" {
		round, code = round+1, ""
	}
	if c.Op == "task" || c.Op == "answer" || c.Op == "supplement" {
		m.record(c.Op, round, c.ID, c.Question, c.Choice, Result{Code: code})
	}
	m.checkAgent()
	if m.report.Problem != "" || c == (Command{Op: "query"}) {
		return m.report
	}
	if !m.accepts(c) {
		rejected := m.report
		rejected.Problem = "Duplicate or mismatched instruction"
		return rejected
	}
	if m.commit(c, round) != nil {
		m.report.Problem = "Could not persist the receipt"
		return m.report
	}
	m.seen[c.ID] = true
	switch c.Op {
	case "task":
		m.round = round
		m.report = Report{Task: c}
		m.sample = Result{}
	case "answer":
		m.report.Answer = c
		if m.agent == nil {
			m.finish(c.Choice)
			return m.report
		}
	case "supplement":
		m.report.Supplement = c
		result := m.sample
		if m.record("supplement_result", round, c.ID, c.Question, "", result) {
			m.report.SupplementResult = &result
		}
		return m.report
	}
	m.pending = make(chan struct{})
	m.next <- review{cmd: c, round: round, sample: m.sample}
	return m.report
}
