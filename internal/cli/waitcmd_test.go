package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// fakeWait is a waiter on a fake clock: sleep advances now by d, records d, then runs the
// step for that sleep (index = sleeps so far), standing in for the daemon moving the task.
func fakeWait(steps ...func()) (*waiter, *[]time.Duration) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	var slept []time.Duration
	w := &waiter{now: func() time.Time { return now }}
	w.sleep = func(d time.Duration) {
		now = now.Add(d)
		slept = append(slept, d)
		if i := len(slept) - 1; i < len(steps) {
			steps[i]()
		}
	}
	return w, &slept
}

// waitRun runs `efk wait` with w and returns the exit code efkerr.Write gives, stdout and stderr.
func waitRun(w *waiter, args ...string) (int, string, string) {
	var out, errb bytes.Buffer
	if err := w.run(args, &out, &errb); err != nil {
		return efkerr.Write(&errb, err), out.String(), errb.String()
	}
	return 0, out.String(), errb.String()
}

func runRef(id, run string) eventlog.RunData {
	return eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: run}}
}

func TestWaitReturnsAtOnceWhenReached(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	w, slept := fakeWait()
	c, out, e := waitRun(w, "p.a", "--until", "claimed,queued,queued")
	if c != 0 || len(*slept) != 0 {
		t.Fatalf("exit %d slept %v: %s", c, *slept, e)
	}
	if want := `{"attempt":0,"id":"p.a","last_error":"","pending":"","reached":true,"status":"queued","until":["claimed","queued"]}` + "\n"; out != want {
		t.Fatalf("got %s", out)
	}
	prev, had := verbs["wait"] // the real verb through Run: already reached, so it never sleeps
	Register("wait", Wait(nil))
	t.Cleanup(func() {
		if delete(verbs, "wait"); had {
			verbs["wait"] = prev
		}
	})
	if c, out, e := run(t, nil, "wait", "p.a", "--until", "queued"); c != 0 || !strings.Contains(out, `"reached":true`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

// --dir may come before the task id, as `efk config set --dir D <key> <value>` takes it.
func TestWaitTakesFlagsBeforeTheTask(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	dir, err := filepath.Abs(".factory")
	if err != nil {
		t.Fatal(err)
	}
	t.Chdir(t.TempDir())
	w, _ := fakeWait()
	if c, out, e := waitRun(w, "--dir", dir, "p.a", "--until", "queued"); c != 0 || !strings.Contains(out, `"reached":true`) {
		t.Fatalf("exit %d: %s %s", c, out, e)
	}
}

func TestWaitPollsUntilReached(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	w, slept := fakeWait(
		func() { emitT(t, em("claimed", runRef("p.a", "r1"))) },
		func() { emitT(t, em("submitted", runRef("p.a", "r1"))) },
	)
	c, out, e := waitRun(w, "p.a", "--until", "submitted", "--interval", "3s")
	if c != 0 || !strings.Contains(out, `"status":"submitted"`) {
		t.Fatalf("exit %d: %s %s", c, out, e)
	}
	if len(*slept) != 2 || (*slept)[0] != 3*time.Second || (*slept)[1] != 3*time.Second {
		t.Fatalf("slept %v", *slept)
	}
}

func TestWaitTimesOut(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	w, slept := fakeWait()
	c, out, e := waitRun(w, "p.a", "--until", "released", "--timeout", "5s")
	if c != 124 || !strings.Contains(e, `"error_code":"WAIT_TIMEOUT"`) || !strings.Contains(e, "task p.a is still queued after 5s, not released") {
		t.Fatalf("exit %d: %s", c, e)
	}
	if want := `{"attempt":0,"id":"p.a","last_error":"","pending":"","reached":false,"status":"queued","until":["released"]}` + "\n"; out != want {
		t.Fatalf("got %s", out)
	}
	if len(*slept) != 3 || (*slept)[0] != 2*time.Second || (*slept)[1] != 2*time.Second || (*slept)[2] != time.Second {
		t.Fatalf("slept %v (default interval 2s, the last sleep cut to the deadline)", *slept)
	}
}

// released and cancelled never change: WAIT_UNREACHABLE (exit 3) unless --until names them.
func TestWaitClosedIsUnreachable(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.b")
	releasedDep(t, "p.r", "main")
	w, slept := fakeWait(func() { emitT(t, em("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.b"}})) })
	c, out, e := waitRun(w, "p.b", "--until", "released")
	if c != 3 || len(*slept) != 1 || !strings.Contains(e, `"error_code":"WAIT_UNREACHABLE"`) || !strings.Contains(e, "task p.b stopped at cancelled, not released") {
		t.Fatalf("exit %d slept %v: %s", c, *slept, e)
	}
	if !strings.Contains(out, `"reached":false,"status":"cancelled"`) {
		t.Fatalf("got %s", out)
	}
	w, _ = fakeWait()
	if c, _, e := waitRun(w, "p.r", "--until", "verified_fail"); c != 3 || !strings.Contains(e, "task p.r stopped at released, not verified_fail") {
		t.Fatalf("exit %d: %s", c, e)
	}
	for id, until := range map[string]string{"p.b": "cancelled", "p.r": "released"} {
		w, _ := fakeWait() // a closed status named in --until is reached
		if c, _, e := waitRun(w, id, "--until", until); c != 0 {
			t.Fatalf("%s: exit %d: %s", id, c, e)
		}
	}
}

// blocked and blocked_human wait for a human: WAIT_NEEDS_HUMAN (exit 4) unless --until names them.
func TestWaitParkedNeedsHuman(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a", "p.b")
	w, slept := fakeWait(func() {
		emitT(t, em("blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.a"}, ErrorCode: "DEPENDENCY_CANCELLED"}))
	})
	c, out, e := waitRun(w, "p.a", "--until", "released")
	if c != 4 || len(*slept) != 1 || !strings.Contains(e, `"error_code":"WAIT_NEEDS_HUMAN"`) ||
		!strings.Contains(e, "task p.a stopped at blocked_human (DEPENDENCY_CANCELLED), not released") {
		t.Fatalf("exit %d slept %v: %s", c, *slept, e)
	}
	if !strings.Contains(out, `"last_error":"DEPENDENCY_CANCELLED","pending":"","reached":false,"status":"blocked_human"`) {
		t.Fatalf("got %s", out)
	}
	emitT(t, em("claimed", runRef("p.b", "r1")), em("submitted", runRef("p.b", "r1")),
		em("blocked", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.b", RunID: "r1"}, ErrorCode: "BASELINE_RED"}))
	w, _ = fakeWait()
	if c, _, e := waitRun(w, "p.b", "--until", "claimed,submitted"); c != 4 || !strings.Contains(e, "task p.b stopped at blocked (BASELINE_RED), not claimed,submitted") {
		t.Fatalf("exit %d: %s", c, e)
	}
	w, _ = fakeWait()
	if c, _, e := waitRun(w, "p.b", "--until", "blocked"); c != 0 {
		t.Fatalf("exit %d: %s", c, e)
	}
}

// A verified_pass task whose merge waits for a human's yes (efk pending) fails WAIT_NEEDS_HUMAN
// at once; once the merge is approved the wait goes on until the task is released.
func TestWaitPendingMergeNeedsHuman(t *testing.T) {
	workSetup(t, "")
	verifiedPass(t, "p.a") // checkout_sync_test.go: queued, claimed, submitted, verified_pass
	merge := eventlog.EffectData{EffectID: "merge-p.a-a1", Kind: MergeKind, TaskRef: eventlog.TaskRef{TaskID: "p.a"}}
	proposed := merge
	proposed.NeedsYes = true
	emitT(t, em("effect_proposed", proposed))
	w, slept := fakeWait()
	c, out, e := waitRun(w, "p.a", "--until", "released")
	if c != 4 || len(*slept) != 0 || !strings.Contains(e, "task p.a is verified_pass and waits for a human on effect:merge-p.a-a1 (efk pending), not released") {
		t.Fatalf("exit %d slept %v: %s", c, *slept, e)
	}
	if !strings.Contains(out, `"pending":"effect:merge-p.a-a1","reached":false,"status":"verified_pass"`) {
		t.Fatalf("got %s", out)
	}
	emitHuman(t, em("effect_approved", eventlog.EffectData{EffectID: "merge-p.a-a1", Approval: eventlog.Approval{ApprovedVia: "tty", Confirm: "x"}}))
	w, slept = fakeWait(func() { emitT(t, em("effect_executed", merge)) })
	if c, out, e := waitRun(w, "p.a", "--until", "released"); c != 0 || len(*slept) != 1 || !strings.Contains(out, `"status":"released"`) {
		t.Fatalf("exit %d slept %v: %s %s", c, *slept, out, e)
	}
}

// A folder factory's verified output waits for the human's approval (output:<task> in efk pending).
func TestWaitHeldOutputNeedsHuman(t *testing.T) {
	reg, _ := folderFactory(t, folderWorker, "test -s out.txt", "")
	tk := heldTask(t, "w", "scan")
	w, slept := fakeWait()
	w.reg = reg
	c, _, e := waitRun(w, tk.TaskID, "--until", "released")
	if c != 4 || len(*slept) != 0 || !strings.Contains(e, "task w.s1 is verified_pass and waits for a human on output:w.s1 (efk pending), not released") {
		t.Fatalf("exit %d slept %v: %s", c, *slept, e)
	}
}

// efk wait decides "waits for a human" with the effect registry its caller gives Wait, as efk
// pending does. A merge that policy needs no yes for (a task at tier AUTO whose PR checks are still
// running, the state efk release leaves it in) is a task still moving, so the wait runs to its
// deadline. Without a registry effect.NeedsYesNow fails closed and counts every proposed effect as
// waiting for a human: WAIT_NEEDS_HUMAN, exit 4. cmd/efk/main_test.go pins that main passes it.
func TestWaitAsksPendingThroughItsRegistry(t *testing.T) {
	releaseSetup(t, "AUTO")
	fakeGHBin(t, `if [ "$2" = view ]; then echo '{"baseRefName":"main","statusCheckRollup":[{"name":"ci","status":"IN_PROGRESS","conclusion":""}]}'; exit 0; fi`)
	if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "CHECKS_PENDING") || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("release: exit %d: %s", c, e)
	}
	if c, out, e := run(t, nil, "pending"); c != 0 || strings.Contains(out, "effect:merge-t1-a1") {
		t.Fatalf("efk pending lists the merge, which then needs a yes: exit %d: %s %s", c, out, e)
	}
	reg := effect.NewRegistry()
	if err := sdlc.Register(reg, nil); err != nil {
		t.Fatal(err)
	}
	args := []string{"t1", "--until", "released", "--timeout", "200ms", "--interval", "1s"}
	for _, tc := range []struct {
		name          string
		reg           *effect.Registry
		exit          int
		code, pending string
	}{
		{"the registry", reg, 124, "WAIT_TIMEOUT", `"pending":""`},
		{"no registry", nil, 4, "WAIT_NEEDS_HUMAN", `"pending":"effect:merge-t1-a1"`},
	} {
		var out, errb bytes.Buffer
		c := 0
		if err := Wait(tc.reg)(args, &out, &errb); err != nil {
			c = efkerr.Write(&errb, err)
		}
		if c != tc.exit || !strings.Contains(errb.String(), `"error_code":"`+tc.code+`"`) || !strings.Contains(out.String(), tc.pending) {
			t.Errorf("%s: exit %d, want %d %s: %s %s", tc.name, c, tc.exit, tc.code, out.String(), errb.String())
		}
	}
}

// A failed board read is retried on the next interval; the third failure in a row ends the wait.
func TestWaitRetriesBoardReads(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	for _, tc := range []struct {
		fails, exit, sleeps int
	}{{2, 0, 2}, {3, 1, 2}} {
		fails := tc.fails
		w, slept := fakeWait()
		w.read = func(ctx context.Context, s *store.FSStore) (board.Board, error) {
			if fails > 0 {
				fails--
				return board.Board{}, errors.New("read events.jsonl: interrupted")
			}
			return s.Board(ctx)
		}
		c, out, e := waitRun(w, "p.a", "--until", "queued")
		if c != tc.exit || len(*slept) != tc.sleeps || (c == 0) != strings.Contains(out, `"reached":true`) || (c == 1) != strings.Contains(e, "interrupted") {
			t.Errorf("%d failures: exit %d slept %v: %s %s", tc.fails, c, *slept, out, e)
		}
	}
}

// Failed board reads end a wait only three in a row: a read that works resets the count. Reads
// that fail two at a time with a good read between never end it (fail, succeed, fail, fail goes
// on); three in a row after a good read still do, and print nothing on stdout.
func TestWaitCountsOnlyReadFailuresInARow(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a", "p.b", "p.c")
	for _, tc := range []struct {
		id, reads string // one letter per board read, in order: f fails, g reads the board
		exit      int
	}{
		{"p.a", "fgffg", 0},  // fail, succeed, fail, fail: never a third failure in a row
		{"p.b", "ffgffg", 0}, // four failures in all, two at a time
		{"p.c", "gfff", 1},   // three in a row, the first after a good read
	} {
		// A sleep follows every read but the last; the last sleep claims the task, so the last read finds it.
		steps := make([]func(), len(tc.reads)-1)
		for i := range steps {
			steps[i] = func() {}
		}
		if tc.exit == 0 {
			steps[len(steps)-1] = func() { emitT(t, em("claimed", runRef(tc.id, "r1"))) }
		}
		w, slept := fakeWait(steps...)
		n := 0
		w.read = func(ctx context.Context, s *store.FSStore) (board.Board, error) {
			if n++; n <= len(tc.reads) && tc.reads[n-1] == 'f' {
				return board.Board{}, errors.New("read events.jsonl: interrupted")
			}
			return s.Board(ctx)
		}
		c, out, e := waitRun(w, tc.id, "--until", "claimed")
		switch {
		case c != tc.exit || len(*slept) != len(tc.reads)-1:
			t.Errorf("reads %s: exit %d, want %d, slept %d times, want %d: %s %s", tc.reads, c, tc.exit, len(*slept), len(tc.reads)-1, out, e)
		case c == 0 && !strings.Contains(out, `"reached":true,"status":"claimed"`):
			t.Errorf("reads %s: got %s", tc.reads, out)
		case c == 1 && (out != "" || !strings.Contains(e, "interrupted")):
			t.Errorf("reads %s: stdout %q, stderr %s", tc.reads, out, e)
		}
	}
}

// A failed read that ends the wait prints nothing on stdout, only the JSON error on stderr, and
// exits 1, as the reference says: the third in a row, one that fails once the deadline has passed,
// and CONFIG_BASELINE_TAMPERED (a damaged applied config blob, which the same poll reads).
func TestWaitReturnedReadFailurePrintsNoStatus(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	check := func(name string, w *waiter, slept *[]time.Duration, wantSleeps int, wantErr string, args ...string) {
		t.Helper()
		c, out, e := waitRun(w, append([]string{"p.a", "--until", "released"}, args...)...)
		if c != 1 || out != "" || len(*slept) != wantSleeps || !strings.Contains(e, wantErr) {
			t.Errorf("%s: exit %d, stdout %q, slept %v, want exit 1, no stdout, %d sleeps and %q: %s", name, c, out, *slept, wantSleeps, wantErr, e)
		}
	}
	failing := func(context.Context, *store.FSStore) (board.Board, error) {
		return board.Board{}, errors.New("read events.jsonl: interrupted")
	}
	w, slept := fakeWait()
	w.read = failing
	check("three in a row", w, slept, 2, "interrupted")

	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	var late []time.Duration
	w = &waiter{now: func() time.Time { return now }, sleep: func(d time.Duration) { now = now.Add(d); late = append(late, d) }}
	w.read = func(ctx context.Context, s *store.FSStore) (board.Board, error) {
		now = now.Add(3 * time.Second) // the read outlasts the whole timeout
		return failing(ctx, s)
	}
	check("after the deadline", w, &late, 0, "interrupted", "--timeout", "2s", "--interval", "1s")

	tamperBlobs(t) // waitcmd_contract_test.go
	w, slept = fakeWait()
	check("CONFIG_BASELINE_TAMPERED", w, slept, 2, "CONFIG_BASELINE_TAMPERED")
}

func TestWaitRefusesBadArgs(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	syn := "efk wait <task_id> --until S[,S...] [--timeout 30m] [--interval 2s] [--dir D]"
	for _, tc := range []struct {
		args []string
		code string
		msg  string
	}{
		{[]string{"p.a", "--until", "done"}, "USAGE", `--until "done" is not a task status; use one or more of queued,claimed,submitted,verified_pass,verified_fail,released,blocked,blocked_human,cancelled`},
		{[]string{"p.a", "--until", "queued,"}, "USAGE", `--until "" is not a task status; use one or more of queued,claimed,submitted,verified_pass,verified_fail,released,blocked,blocked_human,cancelled`},
		{[]string{"p.a"}, "USAGE", syn},
		{[]string{"--until", "queued"}, "USAGE", syn},
		{[]string{"p.a", "p.b", "--until", "queued"}, "USAGE", syn},
		{[]string{"p.a", "--until", "queued", "--timeout", "0s"}, "USAGE", "--timeout must be above 0 and at most 24h"},
		{[]string{"p.a", "--until", "queued", "--timeout", "25h"}, "USAGE", "--timeout must be above 0 and at most 24h"},
		{[]string{"p.a", "--until", "queued", "--interval", "10ms"}, "USAGE", "--interval must be between 100ms and 5m"},
		{[]string{"p.a", "--until", "queued", "--interval", "6m"}, "USAGE", "--interval must be between 100ms and 5m"},
		{[]string{"p.a", "--until", "queued", "--timeout", "bogus"}, "USAGE", syn + `: invalid value "bogus" for flag -timeout: parse error`},
		{[]string{"p.a", "--until", "queued", "--unknown"}, "USAGE", syn + ": flag provided but not defined: -unknown"},
		{[]string{"nope", "--until", "queued"}, "TASK_NOT_FOUND", "no task nope"},
	} {
		w, slept := fakeWait()
		c, out, e := waitRun(w, tc.args...)
		var got efkerr.Error
		dec := json.NewDecoder(strings.NewReader(e))
		if err := dec.Decode(&got); err != nil || dec.More() || c == 0 || out != "" || len(*slept) != 0 || got.Code != tc.code || got.Message != tc.msg {
			t.Errorf("%v: exit %d out %q slept %v: stderr is not exactly one JSON %s %q: %q", tc.args, c, out, *slept, tc.code, tc.msg, e)
		}
	}
}

// The ranges the reference gives are inclusive: --interval 100ms to 5m and --timeout above 0 to
// 24h. The value at each end is accepted and the nearest one outside it is refused;
// TestWaitRefusesBadArgs holds values well outside.
func TestWaitFlagBoundsAreInclusive(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	const (
		badInterval = "--interval must be between 100ms and 5m"
		badTimeout  = "--timeout must be above 0 and at most 24h"
	)
	for _, tc := range []struct{ flag, value, refused string }{ // refused: the USAGE message, "" when accepted
		{"--interval", "99ms", badInterval},
		{"--interval", "100ms", ""},
		{"--interval", "5m", ""},
		{"--interval", "5m1ns", badInterval},
		{"--timeout", "0s", badTimeout},
		{"--timeout", "1ns", ""},
		{"--timeout", "24h", ""},
		{"--timeout", "24h1ns", badTimeout},
	} {
		w, slept := fakeWait()
		// p.a is queued: a value the verb accepts ends the wait at once, with exit 0.
		c, out, e := waitRun(w, "p.a", "--until", "queued", tc.flag, tc.value)
		if tc.refused == "" {
			if c != 0 || len(*slept) != 0 || !strings.Contains(out, `"reached":true`) {
				t.Errorf("%s %s: exit %d slept %v, want it accepted: %s %s", tc.flag, tc.value, c, *slept, out, e)
			}
			continue
		}
		var got efkerr.Error
		dec := json.NewDecoder(strings.NewReader(e))
		if err := dec.Decode(&got); err != nil || dec.More() || c != 2 || out != "" || len(*slept) != 0 || got.Code != "USAGE" || got.Message != tc.refused {
			t.Errorf("%s %s: exit %d out %q slept %v: stderr is not exactly one JSON USAGE %q: %q", tc.flag, tc.value, c, out, *slept, tc.refused, e)
		}
	}
}

// efk wait only reads: it takes no board lock and saves no snapshot, even when its store has
// folded events no snapshot holds yet (FSStore.Close would save one under board.lock).
func TestWaitWritesNothing(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	emitT(t, em("claimed", runRef("p.a", "r1")))
	for _, f := range []string{"snapshot.json", "board.lock"} {
		if err := os.Remove(filepath.Join(".factory", f)); err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
	}
	before := dirState(t, ".factory")
	w, _ := fakeWait()
	if c, _, e := waitRun(w, "p.a", "--until", "released", "--timeout", "3s"); c != 124 {
		t.Fatalf("exit %d: %s", c, e)
	}
	if after := dirState(t, ".factory"); after != before {
		t.Fatalf("wait changed .factory:\nbefore %s\nafter  %s", before, after)
	}
}

// dirState lists every file under dir with its size and modification time.
func dirState(t *testing.T, dir string) string {
	t.Helper()
	var b strings.Builder
	err := filepath.Walk(dir, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		fmt.Fprintf(&b, "%s %d %s\n", p, fi.Size(), fi.ModTime())
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return b.String()
}

// The reference lists `efk wait` and the operator skill points agents at it instead of polling.
func TestWaitDocumented(t *testing.T) {
	for file, want := range map[string]string{
		"../../docs/reference.md":                 "| `wait <task> --until S[,S...] [--timeout 30m] [--interval 2s]` |",
		"../../SKILLS/efk/SKILL.md":               "`efk wait <task> --until released`",
		"../../SKILLS/efk/references/operator.md": "- `efk wait <task> --until released`",
		"../../SKILLS/efk/references/errors.md":   "| `WAIT_NEEDS_HUMAN` |",
	} {
		b, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(b), want) {
			t.Errorf("%s lacks %q", file, want)
		}
	}
}

// The reference's wait row says which outcomes print no status JSON: USAGE, an unknown task, and a
// failed read that ends the wait, CONFIG_BASELINE_TAMPERED among them.
func TestWaitDocumentsTheOutcomesWithoutStdout(t *testing.T) {
	b, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	var rows []string
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "| `wait <task> --until ") {
			rows = append(rows, l)
		}
	}
	if len(rows) != 1 {
		t.Fatalf("docs/reference.md has %d wait rows, want 1", len(rows))
	}
	for _, want := range []string{
		"in every outcome except `USAGE`, `TASK_NOT_FOUND` (unknown task) and a returned failed read, which print only the JSON error on stderr",
		"`CONFIG_BASELINE_TAMPERED`",
	} {
		if !strings.Contains(rows[0], want) {
			t.Errorf("the wait row of docs/reference.md lacks %q", want)
		}
	}
}
