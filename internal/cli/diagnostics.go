package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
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
	// sandbox and base_branch rows.
	diagMaskPrefix = worker.MaskPrefix
	diagRuntimeDir = func() string { return worker.CurrentLocations().Runtime }
	diagGitConfig  = func(args ...string) string { // output only; exit 1 just means "not set"
		out, _ := gitOutput(context.Background(), "", append([]string{"config", "--global"}, args...)...)
		return string(out)
	}
	diagGHAPI = ghAPI
	// diagCgroupOS and diagCgroupProbe are test seams of the cgroup row: the probe starts one
	// throwaway scope under the same cap check a worker gets and reports why it cannot.
	diagCgroupOS    = runtime.GOOS
	diagCgroupProbe = func() error {
		_, err := worker.Run(context.Background(), worker.Spec{Argv: []string{"true"}, Env: []string{"PATH=/usr/bin:/bin"},
			Timeout: 30 * time.Second, MemoryMax: config.MinDaemonMemoryMax, ScopeName: "efk-diagnostics-" + worker.ScopeNonce()})
		return err
	}
)

const (
	diagWarnMB = 1024
	diagFailMB = 100
)

// Diagnostics implements `efk diagnostics [--dir D] [--probe-auth]`: seventeen read-only health
// checks in a fixed order. It writes nothing under the factory dir, prints no env values or
// tokens, and exits 1 when any check fails (the JSON is still printed on stdout). Only with
// --probe-auth it also runs each role harness's auth-status command (see diagAuthProbes) and
// appends an `auth_probe` row.
func Diagnostics(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		fs := flag.NewFlagSet("diagnostics", flag.ContinueOnError)
		fs.SetOutput(errw)
		dir := dirFlag(fs)
		probe := fs.Bool("probe-auth", false, "run each role harness's auth-status command (external CLIs that may refresh local auth files)")
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk diagnostics [--dir D] [--probe-auth]")
		}
		rep := RunDiagnosticsWith(filepath.Clean(*dir), reg, DiagOptions{ProbeAuth: *probe})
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

// DiagOptions are the opt-ins of `efk diagnostics`.
type DiagOptions struct {
	ProbeAuth bool // run the auth probes (external CLIs); off by default
}

// RunDiagnostics runs every check against the factory dir (reg may be nil), read-only: no auth
// probe runs.
func RunDiagnostics(dir string, reg *effect.Registry) DiagReport {
	return RunDiagnosticsWith(dir, reg, DiagOptions{})
}

// RunDiagnosticsWith is RunDiagnostics with opts.
func RunDiagnosticsWith(dir string, reg *effect.Registry, opts DiagOptions) DiagReport {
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
	eff := diagEffective(dir, rp, logOK)
	// A folder factory uses no git and no GitHub: its gh and base_branch rows run nothing.
	gh, base := diagGHCheck, diagBaseBranch
	if eff.Folder() {
		gh = func() DiagCheck { return diagFolderRow("gh") }
		base = func(*config.Config) DiagCheck { return diagFolderRow("base_branch") }
	}

	checks := []DiagCheck{
		diagConfig(dir, reg, rp, logOK),
		diagEventlog(rp),
		diagSnapshot(dir, logSize, snapProblem, snap, rp),
		diagDaemon(dir),
		diagPrecheckDrift(diagDaemonEfk(dir), rp, logOK),
		diagKillswitch(rp, logOK),
		diagClaims(dir, rp, logOK),
		diagHarnesses(dir, reg, rp.versions(logOK), rp.cooldowns(logOK)),
		diagGateTools(dir, eff),
		gh(),
		diagDisk(dir),
		diagEnv(),
	}
	pin := func() DiagCheck { return diagGitPin(rp, logOK) }
	if eff.Folder() {
		pin = func() DiagCheck { return diagFolderRow("git_pin") }
	}
	checks = append(checks, diagSandbox(eff), base(eff), pin(), diagWorktree(eff), diagCgroup(diagLimits(dir, eff)))
	if opts.ProbeAuth {
		checks = append(checks, diagAuthProbes(dir, reg, rp, logOK))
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

// diagDaemonEfk warns when the factory's daemon runs another efk build than this one.
func diagDaemonEfk(dir string) DiagCheck {
	c := DiagCheck{ID: "daemon_efk"}
	e := efkBinFor(dir)
	switch {
	case !e.Installed:
		c.Status, c.Detail = diagOK, "no daemon service installed"
	case !e.Differs:
		c.Status, c.Detail = diagOK, "daemon runs "+e.Path+" ("+e.Build+"), the same build as this efk"
	default:
		path := e.Path
		if path == "" {
			path = "unknown"
		}
		c.Status = diagWarn
		c.Detail = "daemon runs " + path + " (" + e.Build + "); this efk is " + e.ThisEfk + " (" + e.ThisBuild + ")"
		if e.Older {
			c.Detail += "; this efk is the older build"
		}
		c.Fix = "Run `" + e.Fix + "`"
	}
	return c
}

// diagPrecheckDrift adds to a daemon_efk warning (the daemon runs another build than this efk) the
// approved routines that declare a precheck: a daemon built before prechecks existed fires their
// slots without running the command.
func diagPrecheckDrift(c DiagCheck, rp replayResult, logOK bool) DiagCheck {
	if c.Status != diagWarn || !logOK {
		return c
	}
	var ids []string
	for id, r := range rp.tail.Routines {
		if r.Status == "approved" && r.Precheck != "" {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return c
	}
	sort.Strings(ids)
	c.Detail += "; approved routine(s) " + strings.Join(ids, ", ") + " declare a precheck, which an older daemon ignores (it fires the slot without running it)"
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

// versions is the harness id → version map of the replayed board (nil when the log did not replay).
func (r replayResult) versions(logOK bool) map[string]string {
	if !logOK {
		return nil
	}
	return r.tail.HarnessVersions
}

// cooldowns is the replayed board's harness cooldowns (nil when the log did not replay).
func (r replayResult) cooldowns(logOK bool) map[string]board.HarnessCooldown {
	if !logOK {
		return nil
	}
	return r.tail.HarnessCooldowns
}

// cooldownDetail lists the cooldowns still in force at now ("" when none), sorted by key:
// "rate limited: hermes/anthropic until 2026-11-30T07:00:00Z (throttle 2, rate limit)".
func cooldownDetail(cds map[string]board.HarnessCooldown, now time.Time) string {
	keys := make([]string, 0, len(cds))
	for k, cd := range cds {
		if now.Before(cd.Until) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		cd := cds[k]
		s := fmt.Sprintf("%s until %s (throttle %d", k, cd.Until.UTC().Format(time.RFC3339), cd.Consecutive)
		if cd.Reason != "" {
			s += ", " + cd.Reason
		}
		parts = append(parts, s+")")
	}
	if len(parts) == 0 {
		return ""
	}
	return "rate limited: " + strings.Join(parts, "; ")
}

// diagDaemonPath is the PATH the factory's installed daemon service gives its workers and gates
// (servicePath of the service file), with the name to show for it; the current PATH when no
// service is installed or its file sets none.
func diagDaemonPath(dir string) (path, name string) {
	if sp, err := serviceFor(dir, repoRoot(dir)); err == nil {
		if f := sp.installedFile(); f != "" {
			if p := servicePath(f); p != "" {
				return p, "the daemon PATH"
			}
		}
	}
	return os.Getenv("PATH"), "PATH"
}

// diagHarnesses checks every role's harness binary resolves on the daemon's PATH (the current
// PATH without an installed service), and reports each one's
// current version; it warns when that differs from the version its latest claim recorded, and
// when a harness/provider is inside a rate-limit cooldown (the daemon claims nothing for it).
func diagHarnesses(dir string, reg *effect.Registry, claimed map[string]string, cooldowns map[string]board.HarnessCooldown) DiagCheck {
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
	daemonPath, pathName := diagDaemonPath(dir)
	var missing []string
	used := map[string]bool{}
	current := map[string]string{} // harness id → current version ("" = unknown)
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
		path := lookPathIn(bin, daemonPath)
		if path == "" {
			missing = append(missing, fmt.Sprintf("role %s: %s not on %s", n, bin, pathName))
			continue
		}
		if _, seen := current[h]; !seen {
			current[h] = harness.Version(context.Background(), path)
		}
	}
	cool := cooldownDetail(cooldowns, diagNow())
	if len(missing) > 0 {
		c.Status, c.Detail, c.Fix = diagFail, strings.Join(missing, "; "), "Install the missing binary or change roles.<role>.harness, then `efk apply`"
		if cool != "" {
			c.Detail += "; " + cool
		}
		return c
	}
	c.Status, c.Detail = diagOK, fmt.Sprintf("%d harness binaries resolve on %s", len(used), pathName)
	ids := make([]string, 0, len(current))
	for h := range current {
		ids = append(ids, h)
	}
	sort.Strings(ids)
	var vers, drift []string
	for _, h := range ids {
		cur := current[h]
		if cur == "" {
			continue
		}
		vers = append(vers, fmt.Sprintf("%s %s", h, cur))
		if was := claimed[h]; was != "" && was != cur {
			drift = append(drift, fmt.Sprintf("%s was %q at its last claim, now %q", h, was, cur))
		}
	}
	if len(vers) > 0 {
		c.Detail += " (" + strings.Join(vers, "; ") + ")"
	}
	if len(drift) > 0 {
		c.Status, c.Detail = diagWarn, c.Detail+"; version drift: "+strings.Join(drift, "; ")
		c.Fix = "Check the updated harness CLI still works; the next claim records the new version"
	}
	if cool != "" {
		c.Status, c.Detail = diagWarn, c.Detail+"; "+cool
		if c.Fix == "" {
			c.Fix = "Wait for the cooldown to end: the daemon resumes claims for that harness/provider by itself (`efk next` ignores it)"
		}
	}
	return c
}

// diagFolderRow is row id of a folder factory, which needs no git or GitHub: ok, nothing run.
// diagGitPin warns while the factory has no git_pinned event: until a human runs `efk git pin` the
// kernel neither guards its network git calls against a planted git config nor runs the
// post-merge hook after a checkout sync.
func diagGitPin(rp replayResult, logOK bool) DiagCheck {
	c := DiagCheck{ID: "git_pin"}
	switch {
	case !logOK:
		c.Status, c.Detail, c.Fix = diagWarn, "state unknown: event log does not verify", "Run `efk verify-log`"
	case rp.tail.GitConfigSHA256 == "":
		c.Status, c.Detail, c.Fix = diagWarn, "git is unpinned: a planted git config is not detected and the post-merge hook does not run", "Review `git config --list --show-scope` and the post-merge hook, then run `efk git pin` and approve it as a human"
	default:
		c.Status, c.Detail = diagOK, "git config pinned"
		if rp.tail.PostMergeHookSHA256 != "" {
			c.Detail += " with the post-merge hook"
		}
	}
	return c
}

func diagFolderRow(id string) DiagCheck {
	return DiagCheck{ID: id, Status: diagOK, Detail: "not used: folder factory (no git or GitHub)"}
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
		c.Status, c.Detail, c.Fix = diagFail, fmt.Sprintf("%d MiB free under %s (< 100 MiB)", free, dir), "Run `du -sh .factory/* .worktrees/*` and delete old runs/, artifacts/ and finished .worktrees/ dirs (`git worktree remove <dir>`)"
	case free < diagWarnMB:
		c.Status, c.Detail, c.Fix = diagWarn, fmt.Sprintf("%d MiB free under %s (< 1 GiB)", free, dir), "Run `du -sh .factory/* .worktrees/*` and delete old runs/, artifacts/ and finished .worktrees/ dirs (`git worktree remove <dir>`)"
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

// diagEffective is the effective safety config (the applied baseline over schema defaults), or
// nil when the log does not verify or the baseline is unreadable (the config row says which).
func diagEffective(dir string, rp replayResult, logOK bool) *config.Config {
	if !logOK {
		return nil
	}
	applied, err := config.AppliedAt(rp.tail.ConfigSHA256, (&cfgEnv{dir: dir}).blobs())
	if err != nil {
		return nil
	}
	eff, _, err := config.Effective(nil, applied, nil)
	if err != nil {
		return nil
	}
	return eff
}

// diagShort shows path with a leading $HOME as ~.
func diagShort(p string) string {
	if h := os.Getenv("HOME"); h != "" && h != "/" {
		if p == h {
			return "~"
		}
		if r, ok := strings.CutPrefix(p, h+string(filepath.Separator)); ok {
			return "~/" + r
		}
	}
	return p
}

// diagList joins up to 20 items, then "and N more".
func diagList(items []string) string {
	if len(items) > 20 {
		return strings.Join(items[:20], ", ") + fmt.Sprintf(" and %d more", len(items)-20)
	}
	return strings.Join(items, ", ")
}

const diagMaskOnFix = "set sandbox.mask_credentials: true (Linux) and run efk apply"

// diagSandbox: with sandbox.mask_credentials on, masking must run here (fail otherwise) and no
// global git credential helper may store credentials where masking does not reach (warn). With
// it off, every masked location is checked for a credential (warn on any; paths only, never
// contents).
func diagSandbox(eff *config.Config) DiagCheck {
	c := DiagCheck{ID: "sandbox"}
	if eff.MaskCredentials() {
		prefix, err := diagMaskPrefix(maskOptsFor(context.Background(), eff.Folder(), "."))
		if err != nil {
			c.Status, c.Detail, c.Fix = diagFail, "sandbox.mask_credentials is on but masking cannot run: "+worker.Redact(firstLine(err.Error())), efkerr.New("SANDBOX_UNAVAILABLE", "").Remediation
			return c
		}
		n := 0
		for i, a := range prefix { // credential locations only: tmpfs dirs and /dev/null files, not the read-only control-plane binds
			if a == "--tmpfs" || (a == "--ro-bind" && i+1 < len(prefix) && prefix[i+1] == "/dev/null") {
				n++
			}
		}
		if h := uncoveredHelper(); h != "" {
			c.Status, c.Detail = diagWarn, "credential helper not covered by masking: "+worker.Redact(h)
			c.Fix = "Masking hides only the locations in docs/linux.md#credential-masking. Use a covered git credential helper (store or cache without --file/--socket, `gh auth git-credential`, libsecret) or remove this one from your global git config"
			return c
		}
		c.Status, c.Detail = diagOK, fmt.Sprintf("masking %d locations", n)
		return c
	}
	hits, checked, incomplete := credentialHits()
	off := "sandbox.mask_credentials is off"
	if eff == nil {
		off = "masking state unknown (applied config unreadable)"
	}
	if len(hits) > 0 {
		c.Status, c.Detail, c.Fix = diagWarn, off+"; workers and gates can read credentials at: "+diagList(hits), diagMaskOnFix
		return c
	}
	if len(incomplete) > 0 {
		// An incomplete scan is never reported as clean.
		c.Status, c.Detail = diagWarn, off+"; could not check every location fully: "+diagList(incomplete)
		c.Fix = "Make these locations readable by your user (or remove what is unreadable), then rerun efk diagnostics; or " + diagMaskOnFix
		return c
	}
	c.Status, c.Detail = diagOK, fmt.Sprintf("%s; checked %d locations; none holds a credential (%s)", off, len(checked), strings.Join(checked, ", "))
	return c
}

// uncoveredHelper returns the first word of the first global git credential helper that keeps
// credentials somewhere masking does not cover, or "". An empty value resets the helpers listed
// before it under the same key, as git does.
func uncoveredHelper() string {
	var keys []string
	helpers := map[string][]string{}
	add := func(k, v string) {
		if _, ok := helpers[k]; !ok {
			keys = append(keys, k)
		}
		if v = strings.TrimSpace(v); v == "" {
			helpers[k] = []string{}
		} else {
			helpers[k] = append(helpers[k], v)
		}
	}
	if out := strings.TrimSuffix(diagGitConfig("--get-all", "credential.helper"), "\n"); out != "" {
		for _, l := range strings.Split(out, "\n") { // one value per line; an empty line is a reset
			add("credential.helper", l)
		}
	}
	for _, l := range strings.Split(diagGitConfig("--get-regexp", `^credential\..*\.helper$`), "\n") {
		if k, v, _ := strings.Cut(l, " "); k != "" {
			add(k, v)
		}
	}
	for _, k := range keys {
		for _, v := range helpers[k] {
			if !helperCovered(v) {
				return strings.Fields(v)[0]
			}
		}
	}
	return ""
}

// helperCovered: store without --file (~/.git-credentials, ~/.config/git/credentials), cache
// without --socket (its socket under ~/.cache/git/credential or ~/.git-credential-cache),
// `gh auth git-credential` (the gh config dir, or the keyring) and libsecret (the Secret Service
// over the session bus in /run/user/<uid>) keep credentials only where masking reaches.
func helperCovered(v string) bool {
	if strings.Contains(v, "gh auth git-credential") || strings.Contains(v, "libsecret") {
		return true
	}
	f := strings.Fields(v)
	has := func(flag string) bool {
		return slices.ContainsFunc(f[1:], func(a string) bool { return a == flag || strings.HasPrefix(a, flag+"=") })
	}
	switch filepath.Base(f[0]) {
	case "store", "git-credential-store":
		return !has("--file")
	case "cache", "git-credential-cache":
		return !has("--socket")
	}
	return false
}

// credentialHits checks every location masking covers, for a process running as this user now:
// credential dirs holding a file or socket other than ssh's public ones, non-empty credential
// files, SSH_AUTH_SOCK, and sockets under the runtime dir's keyring, gcr and gnupg dirs. It
// returns the hits and the names of what it checked.
func credentialHits() (hits, checked, incomplete []string) {
	loc := worker.CurrentLocations()
	for _, d := range loc.Dirs {
		checked = append(checked, diagShort(d))
		found, problem := credentialEntries(d)
		for _, p := range found {
			hits = append(hits, diagShort(p))
		}
		if problem != "" {
			incomplete = append(incomplete, diagShort(d)+": "+problem)
		}
	}
	for _, f := range loc.Files {
		checked = append(checked, diagShort(f))
		st, err := os.Stat(f)
		switch {
		case err == nil && !st.IsDir() && st.Size() > 0:
			hits = append(hits, diagShort(f))
		case err != nil && !errors.Is(err, fs.ErrNotExist):
			incomplete = append(incomplete, diagShort(f)+": "+err.Error())
		}
	}
	checked = append(checked, "SSH_AUTH_SOCK")
	if os.Getenv("SSH_AUTH_SOCK") != "" {
		hits = append(hits, "SSH_AUTH_SOCK (agent socket)")
	}
	rt := diagRuntimeDir()
	for _, sub := range []string{"keyring", "gcr", "gnupg"} {
		d := filepath.Join(rt, sub)
		checked = append(checked, d)
		found, problem := credentialEntries(d)
		for _, p := range found {
			if st, err := os.Stat(p); err == nil && st.Mode()&fs.ModeSocket != 0 {
				hits = append(hits, p+" (socket)")
			}
		}
		if problem != "" {
			incomplete = append(incomplete, d+": "+problem)
		}
	}
	return hits, checked, incomplete
}

// credentialEntryLimit bounds one location's scan; a location with more entries is reported as
// not fully checked, never as clean.
const credentialEntryLimit = 5000

// credentialEntries lists the regular files and sockets under dir (symlinks resolved, every
// depth) except ssh's public files: known_hosts*, config, authorized_keys, *.pub. A missing dir
// is clean. problem is non-empty when the scan could not cover everything (unreadable entry, or
// more than credentialEntryLimit entries): the caller then never reports the location as clean.
func credentialEntries(dir string) (out []string, problem string) {
	root, err := filepath.EvalSymlinks(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ""
	}
	if err != nil {
		return nil, err.Error()
	}
	st, err := os.Stat(root)
	if err != nil {
		return nil, err.Error()
	}
	if !st.IsDir() {
		return nil, ""
	}
	seen := 0
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if problem == "" {
				problem = "cannot read " + p + ": " + err.Error()
			}
			if d != nil && d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if seen++; seen > credentialEntryLimit {
			problem = fmt.Sprintf("more than %d entries", credentialEntryLimit)
			return fs.SkipAll
		}
		if d.IsDir() {
			return nil
		}
		n := d.Name()
		if strings.HasPrefix(n, "known_hosts") || n == "config" || n == "authorized_keys" || strings.HasSuffix(n, ".pub") {
			return nil
		}
		rel, _ := filepath.Rel(root, p)
		st, err := os.Stat(p)
		switch {
		case err == nil && (st.Mode().IsRegular() || st.Mode()&fs.ModeSocket != 0):
			out = append(out, filepath.Join(dir, rel))
		case err != nil && !errors.Is(err, fs.ErrNotExist) && problem == "":
			problem = "cannot stat " + p + ": " + err.Error()
		}
		return nil
	})
	return out, problem
}

// ghAPI runs `gh api <path>` with a 10 s limit: stdout (gh prints the response body even for an
// HTTP error), stderr (`gh: <message> (HTTP <code>)`), and the run error.
func ghAPI(path string) ([]byte, string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", "api", path)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if ctx.Err() != nil {
		err = errors.New("gh api timed out after 10s")
	}
	return out, stderr.String(), err
}

// diagBaseBranch: every sdlc repo's base branches must refuse direct pushes from this account.
func diagBaseBranch(eff *config.Config) DiagCheck {
	c := DiagCheck{ID: "base_branch"}
	fix := "Require pull requests on the base branch: a ruleset with a pull_request rule and no bypass for this account (SECURITY.md), or classic protection with required reviews that includes administrators"
	if eff == nil {
		c.Status, c.Detail, c.Fix = diagWarn, "could not check: applied config unreadable", "Run `efk config check` and `efk verify-log`"
		return c
	}
	if len(eff.SDLC.Repos) == 0 {
		c.Status, c.Detail = diagOK, "no sdlc repo"
		return c
	}
	if len(eff.SDLC.BaseBranches) == 0 {
		c.Status, c.Detail = diagOK, "no sdlc base branch (efk release merges nothing)"
		return c
	}
	var good, bad []string
	for _, repo := range eff.SDLC.Repos {
		for _, base := range eff.SDLC.BaseBranches {
			if ok, why := branchRequiresPR(repo, base); ok {
				good = append(good, repo+" "+base+": "+why)
			} else {
				bad = append(bad, repo+" "+base+": "+why)
			}
		}
	}
	if len(bad) > 0 {
		c.Status, c.Detail, c.Fix = diagWarn, strings.Join(bad, "; "), fix
		return c
	}
	c.Status, c.Detail = diagOK, strings.Join(good, "; ")
	return c
}

// escapePath escapes each segment of a slash-separated name (a branch) for a URL path.
func escapePath(s string) string {
	seg := strings.Split(s, "/")
	for i := range seg {
		seg[i] = url.PathEscape(seg[i])
	}
	return strings.Join(seg, "/")
}

// branchRequiresPR reports whether base of repo (owner/name) accepts changes only through pull
// requests for this account: rulesets first (a pull_request rule from a ruleset with
// current_user_can_bypass "never"), then classic protection (required reviews and enforced for
// admins). Any API error or unexpected response is "could not check", never ok.
func branchRequiresPR(repo, base string) (bool, string) {
	owner, name, ok := strings.Cut(repo, "/")
	if !ok {
		return false, "could not check: repo is not owner/name"
	}
	r := "repos/" + url.PathEscape(owner) + "/" + url.PathEscape(name)
	b := escapePath(base)
	out, stderr, err := diagGHAPI(r + "/rules/branches/" + b)
	if err != nil {
		return false, "could not check: " + apiReason(stderr, err)
	}
	var rules []struct {
		Type      string `json:"type"`
		RulesetID int64  `json:"ruleset_id"`
	}
	if json.Unmarshal(out, &rules) != nil {
		return false, "could not check: unexpected response from rules/branches"
	}
	var ids []int64
	for _, rl := range rules {
		if rl.Type == "pull_request" && rl.RulesetID != 0 && !slices.Contains(ids, rl.RulesetID) {
			ids = append(ids, rl.RulesetID)
		}
	}
	slices.Sort(ids)
	var reasons []string
	for _, id := range ids {
		out, stderr, err := diagGHAPI(fmt.Sprintf("%s/rulesets/%d", r, id))
		if err != nil {
			return false, "could not check: " + apiReason(stderr, err)
		}
		var rs struct {
			Bypass string `json:"current_user_can_bypass"`
		}
		if json.Unmarshal(out, &rs) != nil {
			return false, fmt.Sprintf("could not check: unexpected response for ruleset %d", id)
		}
		if rs.Bypass == "never" {
			return true, fmt.Sprintf("ruleset %d requires a pull request and this account cannot bypass it", id)
		}
		v := rs.Bypass
		if v == "" {
			v = "unknown"
		}
		reasons = append(reasons, fmt.Sprintf("ruleset %d can be bypassed by this account (%s)", id, v))
	}
	out, stderr, err = diagGHAPI(r + "/branches/" + b + "/protection")
	switch {
	case err != nil && branchNotProtected(out, stderr):
		if len(reasons) == 0 {
			reasons = append(reasons, "no pull_request rule")
		}
	case err != nil:
		return false, "could not check: " + apiReason(stderr, err)
	default:
		var cp struct {
			Reviews       json.RawMessage `json:"required_pull_request_reviews"`
			EnforceAdmins *struct {
				Enabled bool `json:"enabled"`
			} `json:"enforce_admins"`
		}
		if json.Unmarshal(out, &cp) != nil {
			return false, "could not check: unexpected response from branch protection"
		}
		switch {
		case len(cp.Reviews) == 0 || string(cp.Reviews) == "null":
			reasons = append(reasons, "classic protection does not require pull requests")
		case cp.EnforceAdmins == nil || !cp.EnforceAdmins.Enabled:
			reasons = append(reasons, "classic protection exempts admins")
		default:
			return true, "classic protection requires pull requests, admins included"
		}
	}
	return false, strings.Join(reasons, "; ")
}

// branchNotProtected: the classic endpoint's HTTP 404 "Branch not protected" means no classic
// protection, not an error.
func branchNotProtected(body []byte, stderr string) bool {
	var e struct {
		Message string `json:"message"`
	}
	return strings.Contains(stderr, "HTTP 404") && json.Unmarshal(body, &e) == nil && e.Message == "Branch not protected"
}

// apiReason is gh's first stderr line (else the run error), redacted and short.
func apiReason(stderr string, err error) string {
	s := strings.TrimSpace(firstLine(strings.TrimSpace(stderr)))
	if s == "" {
		s = err.Error()
	}
	return worker.Redact(firstLine(s))
}

// diagWorktree reports the worktree hydration config: ok when none or plain, warn when
// worktree.allow_secret_copies lets secret-looking files into every new worktree.
func diagWorktree(eff *config.Config) DiagCheck {
	c := DiagCheck{ID: "worktree"}
	if eff == nil { // the config did not load: the config row says so
		c.Status, c.Detail = diagOK, "no worktree hydration configured"
		return c
	}
	w := eff.Worktree
	switch {
	case eff.Folder():
		c.Status, c.Detail = diagOK, "not used: folder factory (no git worktrees)"
	case len(w.AllowSecretCopies) > 0:
		c.Status = diagWarn
		c.Detail = fmt.Sprintf("worktree.allow_secret_copies lets secret-looking files into every new worktree: %s", strings.Join(w.AllowSecretCopies, ", "))
		c.Fix = "Remove the paths from worktree.allow_secret_copies in efk.yaml and run `efk apply`, unless the task workers may read them"
	case len(w.CopyIgnored) == 0 && w.Setup == "":
		c.Status, c.Detail = diagOK, "no worktree hydration configured"
	default:
		setup := "no setup command"
		if w.Setup != "" {
			setup = "setup command set"
		}
		c.Status, c.Detail = diagOK, fmt.Sprintf("hydrating %d ignored paths; %s", len(w.CopyIgnored), setup)
	}
	return c
}

// diagCgroup reports whether limits.worker_memory_max / limits.gate_memory_max can be enforced. With
// neither set it is ok and runs nothing. On Linux it starts one throwaway scope (the probe), so a
// host that cannot confine runs fails here instead of blocking every task with CGROUP_UNAVAILABLE.
func diagCgroup(l config.Limits) DiagCheck {
	c := DiagCheck{ID: "cgroup"}
	if l.WorkerMemoryMax == "" && l.GateMemoryMax == "" {
		c.Status, c.Detail = diagOK, "no worker or gate memory limit configured"
		return c
	}
	set := fmt.Sprintf("worker_memory_max %s, gate_memory_max %s", orUnset(l.WorkerMemoryMax), orUnset(l.GateMemoryMax))
	if diagCgroupOS != "linux" {
		c.Status, c.Detail = diagOK, set+": soft cap (summed RSS of the run's process tree, sampled every 5 s; an upper bound, not kernel enforcement)"
		return c
	}
	if err := diagCgroupProbe(); err != nil {
		c.Status = diagFail
		c.Detail = set + ": " + firstLine(err.Error())
		c.Fix = "Make `systemd-run --user --scope --quiet true` work (XDG_RUNTIME_DIR, a running user manager, the memory controller delegated to it: docs/linux.md), or remove the limits and run `efk apply`; until then every capped run is blocked with CGROUP_UNAVAILABLE"
		return c
	}
	c.Status, c.Detail = diagOK, set+": per-run systemd scopes work (memory.max verified)"
	return c
}

func orUnset(s string) string {
	if s == "" {
		return "unset"
	}
	return s
}

// diagLimits are the limits the factory runs with: operational keys are read from efk.yaml (the
// file wins, as for `efk next` and `efk verify`), else from the applied config.
func diagLimits(dir string, eff *config.Config) config.Limits {
	if f, err := config.Load(filepath.Join(dir, "efk.yaml"), config.Options{}); err == nil {
		if e, _, err := config.Effective(f, nil, nil); err == nil {
			return e.Limits
		}
	}
	if eff != nil {
		return eff.Limits
	}
	return config.Limits{}
}
