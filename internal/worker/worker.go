// Package worker runs one read-only order reviewer under hc.
package worker

import (
	"strconv"
	"strings"
)

// Target is fixed at pairing. A reconnect must match every field.
type Target struct {
	Socket, Address, Service, Boot string
	ServerPID, PID                 int
	CreatedMS                      int64
}

// A 24-order agent uses a separate grant. Existing pairings keep their limits.
func liveVersion(limit int, real bool) string {
	if real && limit == 24 {
		return "live-v2"
	}
	if limit >= 1 && limit <= 100 && (!real || limit <= 12) {
		return "live-v1"
	}
	return ""
}

func (t Target) grant() (limit int, real, wait bool) {
	if !strings.Contains(t.Boot, ":") {
		return 1, false, false
	}
	parts := strings.Split(t.Boot, ":")
	if len(parts) != 4 || parts[3] == "" || (parts[2] != "fixed" && parts[2] != "agent") {
		return 0, false, false
	}
	limit, err := strconv.Atoi(parts[1])
	real = parts[2] == "agent"
	version := liveVersion(limit, real)
	if err != nil || strconv.Itoa(limit) != parts[1] || version == "" {
		return 0, false, false
	}
	if parts[0] == "rounds-v1" && (!real || limit <= 3) {
		return limit, real, false
	}
	if parts[0] != version {
		return 0, false, false
	}
	return limit, real, true
}

func (t Target) Limits() (limit int, real bool) {
	limit, real, _ = t.grant()
	return limit, real
}

func (t Target) CanWait() bool {
	_, _, wait := t.grant()
	return wait
}

type Command struct {
	Op, ID, Challenge, Task, Question, Choice string `json:",omitempty"`
	Version                                   int    `json:",omitempty"`
	Answer, AfterSupplement                   string `json:",omitempty"`
}

type Result struct {
	Code       string `json:"code"`
	Web        int    `json:"web"`
	Store      int    `json:"store"`
	Difference int    `json:"difference"`
}

const RecordFailure = "Worker could not save the record"

type Report struct {
	Task, Answer   Command
	Question, Code string
	Version        int
	Result         *Result
	Problem        string
	// CanSupplement describes the original result even after a supplement.
	CanSupplement    bool    `json:",omitempty"`
	Supplement       Command `json:",omitzero"`
	SupplementResult *Result `json:",omitempty"`
}

// Link carries one command and one snapshot from the verified process.
type Link interface {
	Send(Command) error
	Read() (Report, error)
	Close() error
}
