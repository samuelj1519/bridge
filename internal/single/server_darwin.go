package single

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"bridge/internal/ledger"
	"bridge/internal/worker"
	"golang.org/x/sys/unix"
)

func private(root string) error {
	var st syscall.Stat_t
	if !filepath.IsAbs(root) || filepath.Clean(root) != root || syscall.Lstat(root, &st) != nil ||
		st.Mode&syscall.S_IFMT != syscall.S_IFDIR || st.Mode&0777 != 0700 || st.Uid != uint32(os.Geteuid()) {
		return errors.New("provide an absolute path to an isolated directory owned by the current user with mode 0700")
	}
	return nil
}

func Init(root, session, socket, address string, limit int, real, prompt bool) error {
	if err := private(root); err != nil {
		return err
	}
	if !identifier.MatchString(session) {
		return errors.New("invalid session ID")
	}
	db, err := ledger.Open(filepath.Join(root, "state"))
	if err != nil {
		return err
	}
	defer db.Close()
	if old, err := db.Load(); err != nil || old != nil {
		return errors.New("cannot pair again in this directory")
	}
	t, err := worker.Pin(context.Background(), root, socket, address)
	if err != nil {
		return err
	}
	if n, model := t.Limits(); n != limit || model != real || n < 1 {
		return errors.New("order limit or processing mode does not match the worker authorization")
	}
	e := engine{store: db}
	s := snapshot{Pair: pair{session, token()}, Target: t, Limit: limit, Real: real, Prompt: prompt,
		Expires: time.Now().Add(time.Hour).UnixMilli(), Paused: true, Epoch: 1, Reason: "Dispatch disabled"}
	if !e.save(s) {
		return errors.New(storageError)
	}
	f, err := os.OpenFile(filepath.Join(root, "pair.json"), os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err = json.NewEncoder(f).Encode(s.Pair); err != nil {
		return err
	}
	return f.Sync()
}

// The ledger's exclusive lock is held before removing a stale listener.
func listen(root, name string) (*net.UnixListener, error) {
	path := filepath.Join(root, name)
	if st, err := os.Lstat(path); err == nil {
		if st.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("refusing to replace an existing file")
		}
		if err = os.Remove(path); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

func Serve(ctx context.Context, root string) error {
	if err := private(root); err != nil {
		return err
	}
	db, err := ledger.Open(filepath.Join(root, "state"))
	if err != nil {
		return err
	}
	defer db.Close()
	e, err := load(db, nil)
	if err != nil {
		return err
	}
	target := e.s.Target
	if n, model := target.Limits(); n != e.s.limit() || model != e.s.Real || n <= len(e.s.Past) {
		return errors.New("archive does not match the worker version or authorization")
	}
	e.connect = func() (worker.Link, error) { return worker.Connect(ctx, root, target) }
	e.wake = make(chan struct{}, 1)
	control, err := listen(root, "control.sock")
	if err != nil {
		return err
	}
	defer control.Close()
	host, err := listen(root, "bridge.sock")
	if err != nil {
		return err
	}
	defer host.Close()

	ctx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer wg.Wait()
	defer cancel()
	done := make(chan error, 2)
	for listener, local := range map[*net.UnixListener]bool{control: true, host: false} {
		wg.Go(func() { done <- e.accept(ctx, listener, local) })
	}
	return e.supervise(ctx, cancel, done)
}

func (e *engine) supervise(ctx context.Context, cancel context.CancelFunc, done <-chan error) error {
	ticker := time.NewTicker(180 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return errors.Join(<-done, <-done)
		case err := <-done:
			cancel()
			return errors.Join(err, <-done)
		case <-e.wake:
		case <-ticker.C:
		}
		e.mu.Lock()
		active := e.unavailable() == "" && e.s.Report.Problem == "" &&
			(e.binding != "" || e.s.Task.Command.ID != "" && !e.s.complete())
		e.mu.Unlock()
		if active {
			e.refresh()
		}
	}
}

func (e *engine) accept(ctx context.Context, l *net.UnixListener, local bool) error {
	stop := context.AfterFunc(ctx, func() { l.Close() })
	defer stop()
	handlers, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer wg.Wait()
	defer cancel()
	slots := make(chan struct{}, 16)
	for {
		c, err := l.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil && errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
			wg.Go(func() {
				defer func() { <-slots }()
				defer c.Close()
				stop := context.AfterFunc(handlers, func() { c.Close() })
				defer stop()
				e.handle(c, local)
			})
		default:
			c.Close()
		}
	}
}

// The long-lived connection carries no payload after binding. EOF here
// invalidates dispatch even before the disconnect handler acquires the lock.
func alive(c *net.UnixConn) bool {
	raw, err := c.SyscallConn()
	if err != nil {
		return false
	}
	live := false
	err = raw.Control(func(fd uintptr) {
		var b [1]byte
		_, _, err := unix.Recvfrom(int(fd), b[:], unix.MSG_PEEK|unix.MSG_DONTWAIT)
		live = err == unix.EAGAIN
	})
	return err == nil && live
}

func (e *engine) handle(c *net.UnixConn, local bool) {
	if c.SetDeadline(time.Now().Add(4*time.Second)) != nil {
		return
	}
	reader := bufio.NewReaderSize(c, 4096)
	line, err := reader.ReadSlice('\n')
	if err != nil {
		return
	}
	var r request
	enc := json.NewEncoder(c)
	dec := json.NewDecoder(bytes.NewReader(line))
	dec.DisallowUnknownFields()
	if dec.Decode(&r) != nil || dec.Decode(new(json.RawMessage)) != io.EOF || reader.Buffered() != 0 {
		_ = enc.Encode(reject("Invalid request"))
		return
	}
	if !local && r.Op == "bind" {
		out := e.bind(r, func() bool { return alive(c) })
		if out.Binding == "" {
			_ = enc.Encode(out)
			return
		}
		defer e.detach(out.Binding)
		out = e.current(out)
		if enc.Encode(out) != nil || out.Error != "" || c.SetReadDeadline(time.Time{}) != nil {
			return
		}
		_, _ = reader.ReadByte()
		return
	}
	_ = enc.Encode(e.current(e.do(r, local)))
}

// Local control has a separate listener and can never enable or dispatch.
func Control(root, op, id string, epoch int) ([]byte, error) {
	if err := private(root); err != nil {
		return nil, err
	}
	c, err := net.DialTimeout("unix", filepath.Join(root, "control.sock"), time.Second)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	if err = c.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
		return nil, err
	}
	if err = json.NewEncoder(c).Encode(request{Op: op, Epoch: epoch, ID: id}); err != nil {
		return nil, err
	}
	b, err := bufio.NewReaderSize(c, 8192).ReadSlice('\n')
	if err != nil {
		return nil, err
	}
	var out response
	if err = json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	if out.Error != "" {
		return nil, errors.New(out.Error)
	}
	if out.View == nil {
		return nil, errors.New("Status unknown")
	}
	if out.View.Expires <= time.Now().UnixMilli() {
		return nil, errors.New(pairExpired)
	}
	return b, nil
}
