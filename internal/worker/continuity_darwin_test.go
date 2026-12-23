package worker

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestContinuityLimits(t *testing.T) {
	for n := 0; n <= 101; n++ {
		for _, mode := range []string{"fixed", "agent"} {
			target := Target{Boot: fmt.Sprintf("live-v2:%d:%s:ABC", n, mode)}
			want := n == 24 && mode == "agent"
			limit, real := target.Limits()
			if real != want || target.CanWait() != want || (want && limit != 24) || (!want && limit != 0) {
				t.Errorf("%s returned %d, %t, wait=%t", target.Boot, limit, real, target.CanWait())
			}
		}
	}
	for _, boot := range []string{
		"live-v1:24:agent:ABC", "rounds-v1:24:agent:ABC", "live-v3:24:agent:ABC",
		"live-v2:024:agent:ABC", "live-v2:24:other:ABC", "live-v2:24:agent:",
	} {
		target := Target{Boot: boot}
		if n, real := target.Limits(); n != 0 || real || target.CanWait() {
			t.Errorf("invalid pairing accepted %q", boot)
		}
	}
}

func TestContinuityLaunch(t *testing.T) {
	root := temp(t)
	socket, _ := hcFixture(t, root)
	script := filepath.Join(root, "agent.sh")
	check(t, os.WriteFile(script, []byte("printf %s \"$3\" >budget\nexec /bin/cat >/dev/null\n"), 0600))
	args := []string{"/bin/sh", script, filepath.Join(root, "weights")}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- runSeries(ctx, root, 24, args) }()
	t.Cleanup(func() { cancel(); check(t, <-done) })
	until(t, func() bool {
		data, _ := os.ReadFile(filepath.Join(root, "budget"))
		return string(data) == "24"
	})
	pin, err := Pin(t.Context(), root, socket, "t1b")
	check(t, err)
	if n, real := pin.Limits(); !strings.HasPrefix(pin.Boot, "live-v2:24:agent:") || n != 24 || !real || !pin.CanWait() {
		t.Fatalf("unexpected pin %+v", pin)
	}
	if r := exchange(t, root, pin, Command{Op: "wait"}, false); r != (Report{}) {
		t.Fatalf("unexpected initial report %+v", r)
	}
}
