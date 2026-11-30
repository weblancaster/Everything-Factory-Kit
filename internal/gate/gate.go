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
	Prefix   []string          // argv prefix for every command (worker.MaskPrefix); nil = none
	Dir      string
	Env      []string
	Slots    int // max concurrent gate runs across processes; <1 = 1
	LockDir  string
	Log      io.Writer
	Timeout  time.Duration // per command; 0 = 30m
	Cache    *Cache        // nil/incomplete = no caching
	// OnStart and OnDone, when set, are called as each gate starts (before its "== gate" header)
	// and after it ran or was answered from the cache, with its exit code (-1 = timed out or
	// stopped). Skipped gates are not reported. Run is sequential (one slot for the whole set,
	// commands in name order), so the calls never overlap.
	OnStart func(name string)
	OnDone  func(name string, code int)
	// MemoryMax caps each gate command's memory in bytes (0 = no cap): on Linux every command runs in
	// its own systemd scope in SliceName, named UnitName(RunID, UnitLabel, n, nonce). A command that
	// cannot be confined fails Run with CGROUP_UNAVAILABLE; one that is OOM-killed sets Result.OOM.
	MemoryMax int64
	SliceName string
	// RunID and UnitLabel name the scopes. The caller picks UnitLabel so that two Run calls sharing a
	// RunID (a baseline and a task run, a repeated verify) never share a unit name.
	RunID     string
	UnitLabel string
}

// nonce is the unit-name suffix (4 random bytes in hex); a test seam.
var nonce = worker.ScopeNonce

// runWorker is worker.Run; a test seam.
var runWorker = worker.Run

// UnitName is the scope of gate command n (its index among the sorted command names):
// efk-<runID>-<label>-<n>-<nonce>. The nonce makes a repeated verify or a retained scope collision-free.
func UnitName(runID, label string, n int, nonce string) string {
	if runID == "" {
		runID = "run"
	}
	if label == "" {
		label = "gate"
	}
	return fmt.Sprintf("efk-%s-%s-%d-%s", runID, label, n, nonce)
}

type Result struct {
	Failed  []string          `json:"failed,omitempty"`
	Skipped []string          `json:"skipped,omitempty"`
	Codes   map[string]int    `json:"codes"`
	Cached  map[string]string `json:"cached,omitempty"` // gate name → source run id
	// Millis is each gate's wall time in milliseconds, for gates that ran (not cached, not skipped).
	Millis map[string]int64 `json:"millis,omitempty"`
	// OOM is set when a gate command was killed for exceeding Spec.MemoryMax; Run stops there.
	OOM bool `json:"oom,omitempty"`
}

func (r Result) OK() bool { return len(r.Failed) == 0 }

// Run holds one slot for the whole gate set and runs commands in name order.
func Run(ctx context.Context, s Spec) (Result, error) {
	res := Result{Codes: map[string]int{}, Millis: map[string]int64{}}
	l, i, err := slot(ctx, s.LockDir, max(s.Slots, 1))
	if err != nil {
		return res, err
	}
	defer func() { _ = l.Release() }()
	// The running gate's group is recorded so `efk sweep` can reap it if efk itself is SIGKILLed.
	pgFile := PgidPath(s.LockDir, i)
	defer func() { _ = os.Remove(pgFile) }()
	names := make([]string, 0, len(s.Commands))
	for n := range s.Commands {
		names = append(names, n)
	}
	sort.Strings(names)
	to := s.Timeout
	if to <= 0 {
		to = 30 * time.Minute
	}
	for idx, n := range names {
		if slices.Contains(s.Skip, n) {
			res.Skipped = append(res.Skipped, n)
			continue
		}
		if s.OnStart != nil {
			s.OnStart(n)
		}
		if s.Log != nil {
			_, _ = fmt.Fprintf(s.Log, "== gate %s\n", n)
		}
		key := ""
		if s.Cache.on() {
			key = s.Cache.Key(n, s.Commands[n], s.Env)
			if src, ok := s.Cache.Lookup(key); ok {
				if res.Cached == nil {
					res.Cached = map[string]string{}
				}
				res.Cached[n] = src
				res.Codes[n] = 0
				if s.Log != nil {
					_, _ = fmt.Fprintf(s.Log, "cached (source run %s)\n", src)
				}
				if s.OnDone != nil {
					s.OnDone(n, 0)
				}
				continue
			}
		}
		began := time.Now()
		ws := worker.Spec{Shell: s.Commands[n], Prefix: s.Prefix, Dir: s.Dir, Env: s.Env, Log: s.Log, Timeout: to,
			OnStart: func(pg int) { _ = os.WriteFile(pgFile, worker.PgidRecord(pg), 0o600) }}
		if s.MemoryMax > 0 {
			ws.MemoryMax, ws.SliceName = s.MemoryMax, s.SliceName
			ws.ScopeName = UnitName(s.RunID, s.UnitLabel, idx, nonce())
		}
		r, err := runWorker(ctx, ws)
		_ = os.Remove(pgFile)
		if err != nil {
			return res, err
		}
		res.Millis[n] = time.Since(began).Milliseconds()
		code := r.Code
		if r.TimedOut || r.Stopped {
			code = -1
		}
		res.Codes[n] = code
		if s.OnDone != nil {
			s.OnDone(n, code)
		}
		if r.OOM {
			res.OOM = true
		}
		if code != 0 {
			res.Failed = append(res.Failed, n)
			if res.OOM {
				break // the limit was hit: the verdict is GATE_OOM, the rest would only repeat it
			}
		} else if key != "" {
			if err := s.Cache.Store(key); err != nil && s.Log != nil {
				_, _ = fmt.Fprintf(s.Log, "gate cache store failed: %v\n", err)
			}
		}
	}
	return res, nil
}

// slot takes the first free of n file locks, polling until one frees or ctx ends.
func slot(ctx context.Context, dir string, n int) (*lock.Lock, int, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, 0, err
	}
	for {
		for i := range n {
			try, cancel := context.WithCancel(ctx)
			cancel()
			if l, err := lock.Acquire(try, SlotPath(dir, i)); err == nil {
				return l, i, nil
			}
		}
		select {
		case <-ctx.Done():
			return nil, 0, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}

// SlotPath is the lock file of gate slot i; PgidPath records the group running in that slot.
func SlotPath(dir string, i int) string { return filepath.Join(dir, fmt.Sprintf("gate-%d.lock", i)) }

func PgidPath(dir string, i int) string { return filepath.Join(dir, fmt.Sprintf("gate-%d.pgid", i)) }

// SlotFree reports whether nobody holds slot i's lock (non-blocking probe).
func SlotFree(dir string, i int) bool {
	try, cancel := context.WithCancel(context.Background())
	cancel()
	l, err := lock.Acquire(try, SlotPath(dir, i))
	if err != nil {
		return false
	}
	_ = l.Release()
	return true
}
