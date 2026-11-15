// Package gate runs the applied `gates.commands` EFK-side (never in the worker), bounded across
// processes by `limits.max_concurrent_gates` file-lock slots.
package gate

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

type Spec struct {
	Commands map[string]string // name → shell command
	Skip     []string          // names not run (baseline_red: allow)
	Dir      string
	Env      []string
	Slots    int // max concurrent gate runs across processes; <1 = 1
	LockDir  string
	Log      io.Writer
	Timeout  time.Duration // per command; 0 = 30m
}

type Result struct {
	Failed  []string       `json:"failed,omitempty"`
	Skipped []string       `json:"skipped,omitempty"`
	Codes   map[string]int `json:"codes"`
}

func (r Result) OK() bool { return len(r.Failed) == 0 }

// Run holds one slot for the whole gate set and runs commands in name order.
func Run(ctx context.Context, s Spec) (Result, error) {
	res := Result{Codes: map[string]int{}}
	l, err := slot(ctx, s.LockDir, max(s.Slots, 1))
	if err != nil {
		return res, err
	}
	defer func() { _ = l.Release() }()
	names := make([]string, 0, len(s.Commands))
	for n := range s.Commands {
		names = append(names, n)
	}
	sort.Strings(names)
	to := s.Timeout
	if to <= 0 {
		to = 30 * time.Minute
	}
	for _, n := range names {
		if slices.Contains(s.Skip, n) {
			res.Skipped = append(res.Skipped, n)
			continue
		}
		if s.Log != nil {
			_, _ = fmt.Fprintf(s.Log, "== gate %s\n", n)
		}
		r, err := worker.Run(ctx, worker.Spec{Shell: s.Commands[n], Dir: s.Dir, Env: s.Env, Log: s.Log, Timeout: to})
		if err != nil {
			return res, err
		}
		code := r.Code
		if r.TimedOut || r.Stopped {
			code = -1
		}
		res.Codes[n] = code
		if code != 0 {
			res.Failed = append(res.Failed, n)
		}
	}
	return res, nil
}

// slot takes the first free of n file locks, polling until one frees or ctx ends.
func slot(ctx context.Context, dir string, n int) (*lock.Lock, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	for {
		for i := range n {
			try, cancel := context.WithCancel(ctx)
			cancel()
			if l, err := lock.Acquire(try, filepath.Join(dir, fmt.Sprintf("gate-%d.lock", i))); err == nil {
				return l, nil
			}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}
