package worker

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

var errIdentity = errors.New("cannot verify original hc member")

// Pin can tolerate hc's first foreground scan lagging terminal creation.
// All other identifiers are fixed from the first observation.
func Pin(ctx context.Context, root, socket, address string) (Target, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var first Target
	for {
		got, ready, err := observeHC(ctx, socket, address)
		if err != nil {
			return Target{}, err
		}
		if first != (Target{}) && first != got {
			return Target{}, errIdentity
		}
		if ready {
			c, boot, err := openMember(ctx, root, got.PID)
			if err != nil {
				return Target{}, err
			}
			c.Close()
			got.Boot = boot
			if n, _ := got.Limits(); n == 0 {
				return Target{}, errIdentity
			}
			return got, nil
		}
		first = got
		select {
		case <-ctx.Done():
			return Target{}, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func Connect(ctx context.Context, root string, t Target) (Link, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	target, ready, err := observeHC(ctx, t.Socket, t.Address)
	if err != nil {
		return nil, err
	}
	target.Boot = t.Boot
	if !ready || t.Boot == "" || target != t {
		return nil, errIdentity
	}
	link, boot, err := openMember(ctx, root, t.PID)
	if err != nil {
		return nil, err
	}
	if boot != t.Boot || ctx.Err() != nil {
		link.Close()
		return nil, errIdentity
	}
	return link, nil
}

// Mirrors hc 0.1.23 terminals.rs parse_id, including earlier shorter IDs.
func validAddress(addr string) bool {
	if len(addr) < 2 || addr[0] != 't' || addr[1] < '1' || addr[1] > '9' {
		return false
	}
	rest, before, size := uint64(addr[1]-'1'), uint64(0), uint64(9)
	for i := 2; i < len(addr); i++ {
		v := strings.IndexByte("0123456789bcdfghjkmnpqrstvwxyz", addr[i])
		if v < 0 {
			return false
		}
		rest = rest*30 + uint64(v)
		before += size
		size *= 30
		if before+rest+1 > math.MaxUint32 {
			return false
		}
	}
	return true
}

func privateDir(path string) bool {
	var st syscall.Stat_t
	return filepath.IsAbs(path) && filepath.Clean(path) == path && syscall.Lstat(path, &st) == nil &&
		st.Mode&syscall.S_IFMT == syscall.S_IFDIR && st.Mode&0077 == 0 && st.Uid == uint32(os.Geteuid())
}

func peerPID(c *net.UnixConn) (int, error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return 0, err
	}
	var pid int
	err = raw.Control(func(fd uintptr) {
		cred, e := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		p, e2 := unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID)
		if e == nil && e2 == nil && int(cred.Uid) == os.Geteuid() {
			pid = p
		}
	})
	if err != nil || pid <= 1 {
		return 0, errIdentity
	}
	return pid, nil
}

func dial(ctx context.Context, path string) (*net.UnixConn, int, error) {
	var st syscall.Stat_t
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || syscall.Lstat(path, &st) != nil ||
		st.Mode&syscall.S_IFMT != syscall.S_IFSOCK || st.Uid != uint32(os.Geteuid()) ||
		(st.Mode&0077 != 0 && !privateDir(filepath.Dir(path))) {
		return nil, 0, errIdentity
	}
	raw, err := (&net.Dialer{}).DialContext(ctx, "unix", path)
	if err != nil {
		return nil, 0, err
	}
	c := raw.(*net.UnixConn)
	pid, err := peerPID(c)
	deadline, ok := ctx.Deadline()
	if err != nil || !ok || c.SetDeadline(deadline) != nil {
		c.Close()
		return nil, 0, errIdentity
	}
	return c, pid, nil
}

type hcStatus struct {
	Core    struct{ ID string }
	PID     int
	Version string
}

// All three queries use the same connection. No startup or input RPCs.
func observeHC(ctx context.Context, socket, address string) (Target, bool, error) {
	if !validAddress(address) {
		return Target{}, false, errIdentity
	}
	c, pid, err := dial(ctx, socket)
	if err != nil {
		return Target{}, false, err
	}
	defer c.Close()
	reader := bufio.NewReaderSize(c, 64<<10)
	call := func(id int, method string, params map[string]string, dst any) bool {
		if json.NewEncoder(c).Encode(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}) != nil {
			return false
		}
		line, err := reader.ReadSlice('\n')
		var reply struct {
			JSONRPC       string
			ID            int
			Error, Result json.RawMessage
		}
		return err == nil && json.Unmarshal(line, &reply) == nil && reply.JSONRPC == "2.0" && reply.ID == id &&
			(len(reply.Error) == 0 || string(reply.Error) == "null") && json.Unmarshal(reply.Result, dst) == nil
	}

	var before, after hcStatus
	var terminal struct {
		Address, State string
		PID            int
		CreatedMS      int64 `json:"created_ms"`
		Foreground     struct{ PID *int }
	}
	if !call(1, "server.status", map[string]string{}, &before) ||
		before.PID != pid || before.Version != "0.1.23" || before.Core.ID == "" ||
		!call(2, "terminal.get", map[string]string{"terminal": address}, &terminal) ||
		terminal.Address != address || terminal.State != "live" || terminal.CreatedMS <= 0 || terminal.PID <= 1 ||
		!call(3, "server.status", map[string]string{}, &after) || after != before || ctx.Err() != nil {
		return Target{}, false, errIdentity
	}
	fg := terminal.Foreground.PID
	if fg != nil && *fg != terminal.PID {
		return Target{}, false, errIdentity
	}
	return Target{Socket: socket, Address: address, Service: before.Core.ID, ServerPID: pid,
		PID: terminal.PID, CreatedMS: terminal.CreatedMS}, fg != nil, nil
}
