package worker

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

type agentProcess struct {
	cmd       *exec.Cmd
	input     io.WriteCloser
	output    io.ReadCloser
	reader    *bufio.Reader
	used      map[string]bool
	exited    chan struct{}
	cleanExit bool // available after exited closes
}

func (a *agentProcess) done() <-chan struct{} {
	if a == nil {
		return nil
	}
	return a.exited
}

func startAgent(root string, args []string, limit int) (*agentProcess, error) {
	if len(args) != 3 || !filepath.IsAbs(args[0]) || !filepath.IsAbs(args[1]) || !filepath.IsAbs(args[2]) {
		return nil, errors.New("need absolute paths to the runtime, agent and model")
	}
	cmd := exec.Command(args[0], args[1], root, args[2], strconv.Itoa(limit))
	cmd.Dir = root
	cmd.Env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=" + root, "TMPDIR=" + root,
		"LANG=en_US.UTF-8", "SHELL=/bin/sh"}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	// Wait must observe an idle exit without closing the reader while the
	// final reply is still buffered. Keep that end of the pipe ourselves.
	out, writer, err := os.Pipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	defer writer.Close()
	cmd.Stdout = writer
	if err := cmd.Start(); err != nil {
		out.Close()
		return nil, err
	}
	a := &agentProcess{cmd: cmd, input: in, output: out, reader: bufio.NewReaderSize(out, 4096),
		used: make(map[string]bool), exited: make(chan struct{})}
	go func() {
		a.cleanExit = cmd.Wait() == nil
		close(a.exited)
	}()
	return a, nil
}

func (a *agentProcess) close() {
	a.input.Close()
	a.output.Close()
	term := time.AfterFunc(4*time.Second, func() { a.cmd.Process.Signal(syscall.SIGTERM) })
	kill := time.AfterFunc(8*time.Second, func() { a.cmd.Process.Kill() })
	<-a.exited
	term.Stop()
	kill.Stop()
}

func (a *agentProcess) nonce() (string, error) {
	for {
		n, err := rand.Int(rand.Reader, big.NewInt(10000))
		if err != nil {
			return "", errors.New("Could not generate a nonce")
		}
		value := fmt.Sprintf("%04d", n.Int64())
		if !a.used[value] {
			a.used[value] = true
			return value, nil
		}
	}
}

// One process owns both turns of every review. A failed exchange ends this
// series, so no later request can inherit a delayed line from an earlier one.
func (a *agentProcess) choose(ctx context.Context, job review) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	stop := context.AfterFunc(ctx, func() {
		a.cmd.Process.Signal(syscall.SIGTERM)
		a.output.Close()
	})
	defer stop()
	nonce, err := a.nonce()
	if err != nil {
		return "", err
	}
	c, sample := job.cmd, job.sample
	req := map[string]any{
		"op": c.Op, "id": c.ID, "nonce": nonce, "choice": c.Choice,
		"code": sample.Code, "web": sample.Web, "store": sample.Store,
	}
	var response struct{ Nonce, Code, Action string }
	if json.NewEncoder(a.input).Encode(req) != nil || readMessage(a.reader, &response) != nil || ctx.Err() != nil {
		return "", errors.New("Agent response interrupted or timed out")
	}
	want := c.Choice
	if c.Op == "task" {
		want = "ask"
	}
	if response.Nonce != nonce || response.Code != sample.Code || response.Action != want {
		return "", errors.New("Agent response did not match the original request")
	}
	return response.Action, nil
}
