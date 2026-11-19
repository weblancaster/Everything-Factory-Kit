// Package diagnostics runs the read-only health checks behind `efk diagnostics`. It never
// appends an event, never writes under the factory dir and never prints an env or token value.
package diagnostics

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

const (
	OK   = "ok"
	Warn = "warn"
	Fail = "fail"

	// MinFreeBytes is the free space the factory dir needs.
	MinFreeBytes = int64(1) << 30
	// DaemonVersionFile is written by the daemon under locks/ so this check can compare versions.
	DaemonVersionFile = "daemon.version"
)

// Check is one result. Fix is empty only when Status is ok.
type Check struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Detail string `json:"detail"`
	Fix    string `json:"fix"`
}

// Report is the --json shape.
type Report struct {
	Checks []Check `json:"checks"`
	Status string  `json:"status"`
}

// Options configures a run. Zero values use the real OS; tests inject the rest.
type Options struct {
	Dir        string // factory state dir (.factory)
	ConfigPath string // default <Dir>/efk.yaml
	Kinds      map[string][]string
	Version    string // this binary's version

	ClaimTimeout time.Duration // default 30m (the worker wall clock)
	Now          func() time.Time
	Environ      func() []string
	LookPath     func(string) (string, error)
	// Run runs a command and reports only whether it exited 0; output is never captured.
	Run    func(ctx context.Context, name string, args ...string) error
	FreeMB func(path string) int64
}

func (o *Options) defaults() {
	if o.ClaimTimeout <= 0 {
		o.ClaimTimeout = 30 * time.Minute
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Environ == nil {
		o.Environ = os.Environ
	}
	if o.LookPath == nil {
		o.LookPath = exec.LookPath
	}
	if o.Run == nil {
		o.Run = func(ctx context.Context, name string, args ...string) error {
			ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			return exec.CommandContext(ctx, name, args...).Run() // stdout/stderr go to /dev/null
		}
	}
	if o.FreeMB == nil {
		o.FreeMB = worker.FreeMB
	}
	if o.ConfigPath == "" {
		o.ConfigPath = filepath.Join(o.Dir, "efk.yaml")
	}
}

// Run executes every check in a fixed order.
func Run(ctx context.Context, o Options) Report {
	o.defaults()
	st := scanLog(ctx, o.Dir)
	cfg, cfgCheck := checkConfig(o)
	checks := []Check{
		checkDaemon(o),
		checkKillswitch(st),
		checkClaims(o, st),
		checkChain(st),
		checkBoard(o, st),
		checkHarnesses(ctx, o, cfg),
		checkGH(ctx, o, cfg),
		cfgCheck,
		checkDisk(o),
		checkHermesEnv(o),
	}
	r := Report{Checks: checks, Status: OK}
	for _, c := range checks {
		switch {
		case c.Status == Fail:
			r.Status = Fail
		case c.Status == Warn && r.Status == OK:
			r.Status = Warn
		}
	}
	return r
}

// logScan is one read-only pass over events.jsonl.
type logScan struct {
	events    int
	chainErr  error // hash chain / corruption
	reduceErr error // first event the reducer rejects
	board     board.Board
	haveBoard bool
	snap      store.Snapshot
	snapSeq   uint64
	atSnap    []byte // board JSON reduced from the log at snapSeq
	atSnapOK  bool
}

func scanLog(ctx context.Context, dir string) *logScan {
	s := &logScan{board: board.New()}
	logPath := filepath.Join(dir, "events.jsonl")
	size := int64(0)
	if fi, err := os.Stat(logPath); err == nil {
		size = fi.Size()
	}
	if snap, err := store.LoadSnapshot(dir, size); err == nil && snap.Seq > 0 {
		s.snap, s.snapSeq = snap, snap.Seq
	}
	s.chainErr = eventlog.ReadFrom(ctx, logPath, 0, "", 0, func(e eventlog.Event, _ int64) error {
		s.events++
		if s.reduceErr == nil {
			if err := board.Apply(&s.board, e); err != nil {
				s.reduceErr = err
			}
		}
		if s.reduceErr == nil && s.snapSeq != 0 && e.Seq == s.snapSeq {
			s.atSnap, _ = json.Marshal(s.board)
			s.atSnapOK = true
		}
		return nil
	})
	s.haveBoard = s.chainErr == nil && s.reduceErr == nil
	return s
}

func checkDaemon(o Options) Check {
	const id = "daemon"
	lockPath := filepath.Join(o.Dir, "locks", "daemon.lock")
	if !lock.Held(lockPath) {
		return Check{id, Warn, "no daemon holds " + lockPath, "efk daemon install   (or run `efk daemon` in a terminal)"}
	}
	b, err := os.ReadFile(filepath.Join(o.Dir, "locks", DaemonVersionFile))
	if err != nil {
		return Check{id, Warn, "daemon is running but did not record its version", "efk daemon uninstall && efk daemon install"}
	}
	dv := strings.TrimSpace(string(b))
	if dv != o.Version {
		return Check{id, Fail, fmt.Sprintf("daemon runs %s, this binary is %s", dv, o.Version), "efk daemon uninstall && efk daemon install"}
	}
	return Check{id, OK, "daemon running, version " + dv, ""}
}

func checkKillswitch(s *logScan) Check {
	const id = "killswitch"
	if !s.haveBoard {
		return Check{id, Warn, "board unavailable (event log unreadable)", "efk verify-log"}
	}
	if s.board.Killswitch {
		return Check{id, Warn, "killswitch is engaged: no work is claimed", "efk pending   (shows the --confirm token), then efk killswitch off --confirm <token>"}
	}
	return Check{id, OK, "killswitch off", ""}
}

func checkClaims(o Options, s *logScan) Check {
	const id = "claims"
	if !s.haveBoard {
		return Check{id, Warn, "board unavailable (event log unreadable)", "efk verify-log"}
	}
	now := o.Now()
	var bad []string
	for _, t := range s.board.Tasks {
		if t.Status != board.StatusClaimed {
			continue
		}
		if t.ClaimedAtUnix > 0 && now.Sub(time.Unix(t.ClaimedAtUnix, 0)) > o.ClaimTimeout {
			bad = append(bad, t.TaskID+" (expired)")
			continue
		}
		if t.RunID == "" {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(o.Dir, "runs", t.RunID, "pgid"))
		if err != nil {
			continue
		}
		if pg, start, ok := worker.ParsePgidRecord(raw); ok && !(worker.GroupAlive(pg) && worker.SameLeader(pg, start)) {
			bad = append(bad, t.TaskID+" (orphaned: worker gone)")
		}
	}
	if len(bad) == 0 {
		return Check{id, OK, "no expired or orphaned claims", ""}
	}
	sort.Strings(bad)
	return Check{id, Fail, strings.Join(bad, ", "), "efk sweep"}
}

func checkChain(s *logScan) Check {
	const id = "event_log"
	switch {
	case errors.Is(s.chainErr, eventlog.ErrChain), errors.Is(s.chainErr, eventlog.ErrCorrupt):
		return Check{id, Fail, s.chainErr.Error(), "efk verify-log   (then restore .factory/events.jsonl from backup)"}
	case s.chainErr != nil:
		return Check{id, Fail, "cannot read the event log: " + s.chainErr.Error(), "ls -l .factory/events.jsonl"}
	}
	return Check{id, OK, strconv.Itoa(s.events) + " events, hash chain verifies", ""}
}

func checkBoard(o Options, s *logScan) Check {
	const id = "board"
	const fix = "efk verify-log   (then delete .factory/snapshot.json; it is only a cache and is rebuilt from the log)"
	if s.reduceErr != nil {
		return Check{id, Fail, "reducing the event log failed: " + s.reduceErr.Error(), "efk verify-log"}
	}
	if s.chainErr != nil {
		return Check{id, Warn, "board not compared (event log unreadable)", "efk verify-log"}
	}
	if s.snapSeq == 0 {
		return Check{id, OK, "no snapshot; the board is rebuilt from the log", ""}
	}
	if !s.atSnapOK {
		return Check{id, Fail, fmt.Sprintf("snapshot is at seq %d, which is not in the event log", s.snapSeq), fix}
	}
	snap, err := json.Marshal(s.snap.Board)
	if err != nil || !bytes.Equal(snap, s.atSnap) {
		return Check{id, Fail, fmt.Sprintf("snapshot.json differs from a fresh reduce at seq %d", s.snapSeq), fix}
	}
	return Check{id, OK, fmt.Sprintf("snapshot matches a fresh reduce at seq %d", s.snapSeq), ""}
}

// harnessBin is the executable each harness adapter runs (internal/harness/adapters.go).
var harnessBin = map[string]string{"claude-code": "claude", "codex": "codex", "pi": "pi", "hermes": "hermes", "antigravity": "agy"}

func checkHarnesses(ctx context.Context, o Options, cfg *config.Config) Check {
	const id = "harnesses"
	if cfg == nil {
		return Check{id, Warn, "no config loaded; harnesses not checked", "efk config check"}
	}
	used := map[string]bool{}
	for _, r := range cfg.Roles {
		if r.Harness != "" {
			used[r.Harness] = true
		}
	}
	if len(used) == 0 {
		return Check{id, OK, "no harness roles configured", ""}
	}
	ids := make([]string, 0, len(used))
	for h := range used {
		ids = append(ids, h)
	}
	sort.Strings(ids)
	var bad []string
	var fix string
	for _, h := range ids {
		bin, known := harnessBin[h]
		if !known {
			bad = append(bad, h+" (unknown harness)")
			fix = "efk config check"
			continue
		}
		if _, err := o.LookPath(bin); err != nil {
			bad = append(bad, bin+" not on PATH")
			fix = "command -v " + bin + "   (install it or fix PATH for the daemon)"
			continue
		}
		if err := o.Run(ctx, bin, "--version"); err != nil {
			bad = append(bad, bin+" --version failed")
			fix = bin + " --version"
		}
	}
	if len(bad) > 0 {
		return Check{id, Fail, strings.Join(bad, ", "), fix}
	}
	return Check{id, OK, strings.Join(ids, ", ") + " runnable", ""}
}

func checkGH(ctx context.Context, o Options, cfg *config.Config) Check {
	const id = "gh_auth"
	bin := "gh"
	if cfg != nil && cfg.Tools.GH != "" {
		bin = cfg.Tools.GH
	}
	if _, err := o.LookPath(bin); err != nil {
		return Check{id, Fail, bin + " not on PATH", "command -v gh   (install the GitHub CLI, then gh auth login)"}
	}
	if err := o.Run(ctx, bin, "auth", "status"); err != nil {
		return Check{id, Fail, "gh auth status failed", "gh auth login"}
	}
	return Check{id, OK, "gh is authenticated", ""}
}

func checkConfig(o Options) (*config.Config, Check) {
	const id = "config"
	cfg, err := config.Load(o.ConfigPath, config.Options{Kinds: o.Kinds})
	if err != nil {
		fix := "efk config check"
		if _, serr := os.Stat(o.ConfigPath); serr != nil {
			fix = "efk init"
		}
		return nil, Check{id, Fail, firstLine(err.Error()), fix}
	}
	return cfg, Check{id, OK, o.ConfigPath + " loads", ""}
}

func checkDisk(o Options) Check {
	const id = "disk"
	free := o.FreeMB(o.Dir)
	if free < 0 {
		return Check{id, OK, "free space is not measurable on this OS", ""}
	}
	if free < MinFreeBytes>>20 {
		return Check{id, Fail, fmt.Sprintf("%d MB free under %s, need at least %d", free, o.Dir, MinFreeBytes>>20),
			"du -sh .factory/runs .factory/artifacts   (remove old run dirs)"}
	}
	return Check{id, OK, fmt.Sprintf("%d MB free", free), ""}
}

// checkHermesEnv lists HERMES_* variable NAMES only; values are never read into the output.
func checkHermesEnv(o Options) Check {
	const id = "hermes_env"
	var names []string
	for _, kv := range o.Environ() {
		if k, _, _ := strings.Cut(kv, "="); strings.HasPrefix(k, "HERMES_") {
			names = append(names, k)
		}
	}
	if len(names) == 0 {
		return Check{id, OK, "no HERMES_* variables inherited", ""}
	}
	sort.Strings(names)
	return Check{id, Warn, "inherited into the daemon environment: " + strings.Join(names, ", "),
		"env -u " + strings.Join(names, " -u ") + " efk daemon"}
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}
