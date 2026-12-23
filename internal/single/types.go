// Package single coordinates read-only reviews on one paired host and hc process.
package single

import (
	"crypto/rand"
	"sync"

	"bridge/internal/worker"
)

type pair struct {
	Session string `json:"session"`
	Key     string `json:"key"`
}

type request struct {
	Session         string `json:"session,omitempty"`
	Key             string `json:"key,omitempty"`
	Binding         string `json:"binding,omitempty"`
	Op              string `json:"op"`
	ID              string `json:"id,omitempty"`
	Epoch           int    `json:"epoch,omitempty"`
	AfterSeq        int    `json:"afterSeq,omitempty"`
	Task            string `json:"task,omitempty"`
	Question        string `json:"question,omitempty"`
	Version         int    `json:"version,omitempty"`
	Choice          string `json:"choice,omitempty"`
	Answer          string `json:"answer,omitempty"`
	AfterSupplement string `json:"afterSupplement,omitempty"`
}

type receipt struct {
	ID       string `json:"id"`
	Received bool   `json:"received"`
	Choice   string `json:"choice,omitempty"`
}

type question struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
	Code    string `json:"code"`
}

type control struct {
	Generation int    `json:"generation"`
	ID         string `json:"id"`
	Op         string `json:"op"`
	Epoch      int    `json:"epoch"`
}

type event struct {
	Kind string `json:"kind"`
	At   int64  `json:"at"`
}

type view struct {
	Round            int            `json:"round"`
	Limit            int            `json:"limit"`
	Real             bool           `json:"real"`
	History          bool           `json:"history,omitempty"`
	Prompt           bool           `json:"prompt,omitempty"`
	FirstUse         bool           `json:"firstUse,omitempty"`
	FirstOffline     bool           `json:"firstOffline,omitempty"`
	CanSupplement    bool           `json:"canSupplement,omitempty"`
	ResumeBlocked    bool           `json:"resumeBlocked,omitempty"`
	Generation       int            `json:"generation"`
	Seq              int            `json:"seq"`
	UpdatedAt        int64          `json:"updatedAt"`
	Events           []event        `json:"events"`
	Epoch            int            `json:"epoch"`
	Paused           bool           `json:"paused"`
	Online           bool           `json:"online"`
	Reason           string         `json:"reason"`
	Expires          int64          `json:"expires"`
	Task             *receipt       `json:"task,omitempty"`
	Answer           *receipt       `json:"answer,omitempty"`
	Question         *question      `json:"question,omitempty"`
	Result           *worker.Result `json:"result,omitempty"`
	Supplement       *receipt       `json:"supplement,omitempty"`
	SupplementResult *worker.Result `json:"supplementResult,omitempty"`
}

type response struct {
	View    *view    `json:"view,omitempty"`
	Binding string   `json:"binding,omitempty"`
	Error   string   `json:"error,omitempty"`
	Control *control `json:"control,omitempty"`
}

type attempt struct {
	Generation int
	Command    worker.Command
	Epoch      int
	Start      bool `json:",omitempty"`
}

type firstSeen struct {
	TaskRegistered, TaskReceived, Question                     int64
	AnswerRegistered, AnswerReceived                           int64
	Result, Interrupted                                        int64
	SupplementRegistered, SupplementReceived, SupplementResult int64
}

type business struct {
	Task, Answer, Supplement attempt
	Report                   worker.Report
	Seen                     firstSeen
	Interrupted              bool
}

type snapshot struct {
	business
	Past                   []business
	Limit                  int
	Real                   bool
	Prompt                 bool `json:"prompt,omitempty"`
	FirstOffline           bool `json:"firstOffline,omitempty"`
	Pair                   pair
	Target                 worker.Target
	Expires                int64
	Expired                bool `json:",omitempty"`
	UpdatedAt              int64
	Seq, Epoch, Generation int
	Paused, Online         bool
	Reason                 string
	Controls               []control
}

type journal interface {
	Save([]byte) error
	Load() ([]byte, error)
}

type dial func() (worker.Link, error)

type engine struct {
	mu      sync.Mutex
	store   journal
	s       snapshot
	binding string
	alive   func() bool
	connect dial
	failed  bool
	changed chan struct{}
	wake    chan struct{}
}

func token() string              { return rand.Text() }
func reject(msg string) response { return response{Error: msg} }
