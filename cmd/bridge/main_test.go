//go:build darwin

package main

import (
	"syscall"
	"testing"
)

func TestPromptInit(t *testing.T) {
	defer syscall.Umask(syscall.Umask(0077))
	for _, flags := range [][]string{nil, {"--prompt"}, {"2", "fixed"}, {"2", "fixed", "--prompt"}, {"2", "agent", "--prompt"}} {
		args := append([]string{"init", "relative", "chat", "socket", "address"}, flags...)
		if err := run(args); err == nil || err.Error() != "provide an absolute path to an isolated directory owned by the current user with mode 0700" {
			t.Fatalf("%v did not reach initialization: %v", flags, err)
		}
	}
	for _, flags := range [][]string{{"--prompt"}, {"address", "--prompt", "--prompt"}, {"address", "1", "--prompt"}, {"address", "101", "fixed", "--prompt"}} {
		args := append([]string{"init", "relative", "chat", "socket"}, flags...)
		if err := run(args); err == nil || err.Error() != usage {
			t.Fatalf("%v should be rejected as invalid syntax: %v", flags, err)
		}
	}
}
