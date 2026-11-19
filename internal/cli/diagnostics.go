package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

const (
	diagOK   = "ok"
	diagWarn = "warn"
	diagFail = "fail"
)

// DiagCheck is one row of `efk diagnostics`.
type DiagCheck struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Detail string `json:"detail"`
	Fix    string `json:"fix"`
}

// DiagReport is the `efk diagnostics` output: overall status is the worst row.
type DiagReport struct {
	Status string      `json:"status"`
	Checks []DiagCheck `json:"checks"`
}

// Seams tests swap; production uses the real thing.
var (
	diagGH      = func() error { return exec.Command("gh", "auth", "status").Run() } // output discarded: it can show a token
	diagFreeMB  = worker.FreeMB
	diagNow     = time.Now
	diagGroupOK = func(pg int, start string) bool { return worker.GroupAlive(pg) && worker.SameLeader(pg, start) }
)

const (
	diagWarnMB = 1024
	diagFailMB = 100
)

// Diagnostics implements `efk diagnostics [--dir D]`: ten read-only health checks in a fixed
// order. It writes nothing under the factory dir, prints no env values or tokens, and exits 1
// when any check fails (the JSON is still printed on stdout).
func Diagnostics(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		fs := flag.NewFlagSet("diagnostics", flag.ContinueOnError)
		fs.SetOutput(errw)
		dir := dirFlag(fs)
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk diagnostics [--dir D]")
		}
		rep := RunDiagnostics(filepath.Clean(*dir), reg)
		if err := writeJSON(out, rep); err != nil {
			return err
		}
		if rep.Status == diagFail {
			return exitStatus(1)
		}
		return nil
	}
}

// replayResult is one pass over the log: chain check, tail board, and the board as it stood at
// the snapshot's own offset.
type replayResult struct {
	err      error
	tail     board.Board
	atSnap   []byte // JSON of the board at snapOff, nil if the log has no event ending there
	atSnapSq uint64
}

func replayLog(path string, snapOff int64) replayResult {
	r := replayResult{tail: board.New()}
	if err := eventlog.CheckFormat(path); err != nil {
		r.err = err
		return r
	}
	b := board.New()
	if snapOff == 0 {
		r.atSnap, _ = json.Marshal(b)
	}
	r.err = eventlog.ReadFrom(context.Background(), path, 0, "", 0, func(e eventlog.Event, next int64) error {
		if err := board.Apply(&b, e); err != nil {
			return fmt.Errorf("%w: seq %d: %v", eventlog.ErrCorrupt, e.Seq, err)
		}
		if next == snapOff {
			r.atSnap, _ = json.Marshal(b)
			r.atSnapSq = e.Seq
		}
		return nil
	})
	r.tail = b
	return r
}

// RunDiagnostics runs every check against the factory dir (reg may be nil).
func RunDiagnostics(dir string, reg *effect.Registry) DiagReport {
	logPath := filepath.Join(dir, "events.jsonl")
	snapPath := filepath.Join(dir, "snapshot.json")
	var logSize int64
	if st, err := os.Stat(logPath); err == nil {
		logSize = st.Size()
	}
	// Snapshot facts first: the replay needs its offset.
	var snap store.Snapshot
	var snapProblem string
	switch raw, err := os.ReadFile(snapPath); {
	case errors.Is(err, os.ErrNotExist):
		snapProblem = "snapshot.json is missing"
	case err != nil:
		snapProblem = "snapshot.json is unreadable"
	case json.Unmarshal(raw, &snap) != nil:
		snapProblem = "snapshot.json is malformed JSON"
	case snap.Offset > logSize:
		snapProblem = fmt.Sprintf("snapshot offset %d is past the log size %d", snap.Offset, logSize)
	}
	rp := replayLog(logPath, snap.Offset)
	logOK := rp.err == nil

	checks := []DiagCheck{
		diagConfig(dir, reg, rp, logOK),
		diagEventlog(rp),
		diagSnapshot(dir, logSize, snapProblem, snap, rp),
		diagDaemon(dir),
		diagKillswitch(rp, logOK),
		diagClaims(dir, rp, logOK),
		diagHarnesses(dir, reg),
		diagGHCheck(),
		diagDisk(dir),
		diagEnv(),
	}
	rep := DiagReport{Status: diagOK, Checks: checks}
	for _, c := range checks {
		if c.Status == diagFail {
			rep.Status = diagFail
		} else if c.Status == diagWarn && rep.Status == diagOK {
			rep.Status = diagWarn
		}
	}
	return rep
}

func firstLine(s string) string {
	s, _, _ = strings.Cut(s, "\n")
	if len(s) > 200 {
		s = s[:200]
	}
	return s
}

func diagConfig(dir string, reg *effect.Registry, rp replayResult, logOK bool) DiagCheck {
	c := DiagCheck{ID: "config"}
	e := &cfgEnv{dir: dir, reg: reg}
	file, err := config.Load(e.file(), e.opts())
	if err != nil {
		c.Status, c.Detail, c.Fix = diagFail, "efk.yaml does not load: "+firstLine(err.Error()), "Fix the listed problems, then run `efk config check`"
		return c
	}
	if !logOK {
		c.Status, c.Detail, c.Fix = diagWarn, "efk.yaml loads; applied state unknown because the event log does not verify", "Run `efk verify-log`"
		return c
	}
	applied, err := config.AppliedAt(rp.tail.ConfigSHA256, e.blobs())
	if err != nil {
		c.Status, c.Detail, c.Fix = diagFail, "applied config baseline unreadable: "+firstLine(err.Error()), "Restore .factory/blobs from backup, or re-run `efk apply` as a human"
		return c
	}
	if n := len(config.Diff(file, applied)); n > 0 {
		c.Status, c.Detail, c.Fix = diagWarn, fmt.Sprintf("efk.yaml differs from applied: %d safety changes pending", n), "Review with `efk config diff`, then `efk apply`"
		return c
	}
	c.Status, c.Detail = diagOK, "efk.yaml loads and is applied"
	return c
}

func diagEventlog(rp replayResult) DiagCheck {
	c := DiagCheck{ID: "eventlog"}
	switch {
	case rp.err == nil:
		c.Status, c.Detail = diagOK, fmt.Sprintf("hash chain verifies (head seq %d), format ≤ v%d", rp.tail.HeadSeq, eventlog.FormatVersion)
	case errors.Is(rp.err, eventlog.ErrFormatNewer):
		c.Status, c.Detail, c.Fix = diagFail, "FORMAT_NEWER: "+firstLine(rp.err.Error()), "Install a newer efk with `efk install-self`"
	default:
		c.Status, c.Detail, c.Fix = diagFail, "broken chain: "+firstLine(rp.err.Error()), "Run `efk verify-log` to find the first bad seq; restore events.jsonl from backup"
	}
	return c
}

func diagSnapshot(dir string, logSize int64, problem string, snap store.Snapshot, rp replayResult) DiagCheck {
	c := DiagCheck{ID: "snapshot"}
	if problem != "" {
		c.Status, c.Detail, c.Fix = diagWarn, problem, "rebuilt automatically on next efk command"
		return c
	}
	if rp.err != nil {
		c.Status, c.Detail, c.Fix = diagWarn, "cannot compare with the log: event log does not verify", "Run `efk verify-log`"
		return c
	}
	loaded, err := store.LoadSnapshot(dir, logSize) // same normalisation the store applies
	if err != nil {
		c.Status, c.Detail, c.Fix = diagWarn, "snapshot.json is unreadable", "rebuilt automatically on next efk command"
		return c
	}
	got, _ := json.Marshal(loaded.Board)
	if rp.atSnap == nil || rp.atSnapSq != snap.Seq || !bytes.Equal(got, rp.atSnap) {
		c.Status, c.Detail, c.Fix = diagFail, fmt.Sprintf("snapshot state differs from the log at seq %d", snap.Seq), "Delete .factory/snapshot.json; it is rebuilt from the log on the next efk command"
		return c
	}
	c.Status, c.Detail = diagOK, fmt.Sprintf("snapshot matches the log at seq %d (log head %d)", snap.Seq, rp.tail.HeadSeq)
	return c
}

func diagDaemon(dir string) DiagCheck {
	c := DiagCheck{ID: "daemon"}
	held := lock.Held(filepath.Join(dir, "locks", "daemon.lock"))
	installed := false
	if sp, err := serviceFor(dir, repoRoot(dir)); err == nil {
		installed = sp.installedFile() != ""
	}
	switch {
	case !installed:
		c.Status, c.Detail, c.Fix = diagWarn, "daemon service is not installed", "Run `efk daemon install`"
		if held {
			c.Detail = "daemon service is not installed (a daemon is running by hand)"
		}
	case !held:
		c.Status, c.Detail, c.Fix = diagFail, "daemon service is installed but not running (lock not held)", "Run `efk daemon status`; reinstall with `efk daemon install` if it stays down"
	default:
		c.Status, c.Detail = diagOK, "daemon service installed and running"
	}
	return c
}

func diagKillswitch(rp replayResult, logOK bool) DiagCheck {
	c := DiagCheck{ID: "killswitch"}
	switch {
	case !logOK:
		c.Status, c.Detail, c.Fix = diagWarn, "state unknown: event log does not verify", "Run `efk verify-log`"
	case rp.tail.Killswitch:
		c.Status, c.Detail, c.Fix = diagWarn, "killswitch is on: irreversible and financial effects are denied", "Run `efk pending` for the token, then `efk killswitch off --confirm <token>` as a human"
	default:
		c.Status, c.Detail = diagOK, "killswitch is off"
	}
	return c
}

func diagClaims(dir string, rp replayResult, logOK bool) DiagCheck {
	c := DiagCheck{ID: "claims"}
	if !logOK {
		c.Status, c.Detail, c.Fix = diagWarn, "cannot list claims: event log does not verify", "Run `efk verify-log`"
		return c
	}
	var ids []string
	for id, t := range rp.tail.Tasks {
		if t.Status == board.StatusClaimed {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	var bad []string
	for _, id := range ids {
		t := rp.tail.Tasks[id]
		alive := false
		if t.RunID != "" {
			if b, err := os.ReadFile(filepath.Join(dir, "runs", t.RunID, "pgid")); err == nil {
				if pg, start, ok := worker.ParsePgidRecord(b); ok {
					alive = diagGroupOK(pg, start)
				}
			}
		}
		if !alive {
			age := "unknown"
			if t.ClaimedAtUnix > 0 {
				age = diagNow().Sub(time.Unix(t.ClaimedAtUnix, 0)).Round(time.Second).String()
			}
			bad = append(bad, fmt.Sprintf("task %s run %s age %s", id, t.RunID, age))
		}
	}
	if len(bad) > 0 {
		c.Status, c.Detail, c.Fix = diagWarn, "worker gone for claimed "+strings.Join(bad, "; "), "Run `efk sweep`"
		return c
	}
	c.Status, c.Detail = diagOK, fmt.Sprintf("%d claimed tasks, all workers alive", len(ids))
	return c
}

func diagHarnesses(dir string, reg *effect.Registry) DiagCheck {
	c := DiagCheck{ID: "harnesses"}
	e := &cfgEnv{dir: dir, reg: reg}
	file, err := config.Load(e.file(), e.opts())
	if err != nil {
		c.Status, c.Detail, c.Fix = diagFail, "cannot read roles: efk.yaml does not load", "Run `efk config check`"
		return c
	}
	roles := make([]string, 0, len(file.Roles))
	for n := range file.Roles {
		roles = append(roles, n)
	}
	sort.Strings(roles)
	var missing []string
	used := map[string]bool{}
	for _, n := range roles {
		h := file.Roles[n].Harness
		if h == "" {
			continue
		}
		a, err := harness.Get(h)
		if err != nil {
			missing = append(missing, fmt.Sprintf("role %s: unknown harness %s", n, h))
			continue
		}
		sp, err := a.Build(harness.Invocation{CapsulePath: "capsule.md", RunDir: os.TempDir(), Workspace: "."})
		if err != nil || len(sp.Argv) == 0 {
			continue
		}
		bin := sp.Argv[0]
		used[bin] = true
		if _, err := exec.LookPath(bin); err != nil {
			missing = append(missing, fmt.Sprintf("role %s: %s not on PATH", n, bin))
		}
	}
	if len(missing) > 0 {
		c.Status, c.Detail, c.Fix = diagFail, strings.Join(missing, "; "), "Install the missing binary or change roles.<role>.harness, then `efk apply`"
		return c
	}
	c.Status, c.Detail = diagOK, fmt.Sprintf("%d harness binaries resolve on PATH", len(used))
	return c
}

func diagGHCheck() DiagCheck {
	c := DiagCheck{ID: "gh"}
	if err := diagGH(); err != nil {
		c.Status, c.Detail, c.Fix = diagFail, "`gh auth status` failed", "Run `gh auth login`"
		return c
	}
	c.Status, c.Detail = diagOK, "gh is authenticated"
	return c
}

func diagDisk(dir string) DiagCheck {
	c := DiagCheck{ID: "disk"}
	free := diagFreeMB(dir)
	switch {
	case free < 0:
		c.Status, c.Detail = diagOK, "free space unknown on this platform"
	case free < diagFailMB:
		c.Status, c.Detail, c.Fix = diagFail, fmt.Sprintf("%d MiB free under %s (< 100 MiB)", free, dir), "Run `du -sh .factory/*` and delete old runs/ and artifacts/ dirs"
	case free < diagWarnMB:
		c.Status, c.Detail, c.Fix = diagWarn, fmt.Sprintf("%d MiB free under %s (< 1 GiB)", free, dir), "Run `du -sh .factory/*` and delete old runs/ and artifacts/ dirs"
	default:
		c.Status, c.Detail = diagOK, fmt.Sprintf("%d MiB free under %s", free, dir)
	}
	return c
}

func diagEnv() DiagCheck {
	c := DiagCheck{ID: "env"}
	var names []string
	for _, kv := range os.Environ() {
		if k, _, _ := strings.Cut(kv, "="); strings.HasPrefix(k, "HERMES_") {
			names = append(names, k) // names only, never values
		}
	}
	sort.Strings(names)
	if len(names) > 0 {
		c.Status, c.Detail, c.Fix = diagWarn, "HERMES_* set in this environment: "+strings.Join(names, ", "), "Run `unset "+strings.Join(names, " ")+"` before efk"
		return c
	}
	c.Status, c.Detail = diagOK, "no HERMES_* variables set"
	return c
}
