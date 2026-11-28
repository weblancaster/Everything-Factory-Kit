package cli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// efk wait decides each poll in one order: a failed read, an unknown task, a status in --until,
// released or cancelled, blocked or blocked_human, an `efk pending` item of the task, the
// deadline, then a sleep. These tests pin the parts of that order, of the deadline and of the
// --until check that waitcmd_test.go leaves open (review round 1 of #543).

// tamperBlobs overwrites every blob under .factory, the applied config's included. Blobs are
// 0444, so each one is made writable first: a write that failed would leave the blob intact and
// let a tamper test pass vacuously.
func tamperBlobs(t *testing.T) {
	t.Helper()
	n := 0
	err := filepath.Walk(filepath.Join(".factory", "blobs"), func(p string, fi os.FileInfo, err error) error {
		if err != nil || fi.IsDir() {
			return err
		}
		n++
		if err := os.Chmod(p, 0o644); err != nil {
			return err
		}
		return os.WriteFile(p, []byte("{not the blob}"), 0o644)
	})
	if err != nil || n == 0 {
		t.Fatalf("tampered %d blobs: %v", n, err)
	}
}

// A status that the rules before the pending item decide (in --until, released, cancelled,
// blocked_human) never reads the applied config, so a damaged config blob cannot turn exit 0, 3
// or 4 into exit 1. A status they leave open still fails closed, as `efk pending` does.
func TestWaitDecidedStatusNeverReadsTheAppliedConfig(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a", "p.b", "p.c")
	releasedDep(t, "p.r", "main")
	emitT(t, em("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.b"}}))
	emitT(t, em("blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.c"}, ErrorCode: "DEPENDENCY_CANCELLED"}))
	tamperBlobs(t)
	for _, tc := range []struct {
		id, until string
		exit      int
	}{{"p.a", "queued", 0}, {"p.r", "released", 0}, {"p.b", "released", 3}, {"p.c", "released", 4}} {
		w, slept := fakeWait()
		if c, out, e := waitRun(w, tc.id, "--until", tc.until); c != tc.exit || len(*slept) != 0 {
			t.Errorf("%s --until %s: exit %d, want %d, slept %v: %s %s", tc.id, tc.until, c, tc.exit, *slept, out, e)
		}
	}
	w, slept := fakeWait()
	if c, _, e := waitRun(w, "p.a", "--until", "released", "--timeout", "10s"); c != 1 || len(*slept) != 2 || !strings.Contains(e, "CONFIG_BASELINE_TAMPERED") {
		t.Fatalf("a queued task that --until released leaves open: exit %d slept %v: %s", c, *slept, e)
	}
}

// A status in --until is reached even while an effect of the task waits for a human's yes: the
// status comes before the pending item, and pending stays empty.
func TestWaitReachedBeatsAPendingItem(t *testing.T) {
	workSetup(t, "")
	verifiedPass(t, "p.a")
	emitT(t, em("effect_proposed", eventlog.EffectData{EffectID: "merge-p.a-a1", Kind: MergeKind, TaskRef: eventlog.TaskRef{TaskID: "p.a"}, NeedsYes: true}))
	w, slept := fakeWait()
	c, out, e := waitRun(w, "p.a", "--until", "verified_pass")
	if c != 0 || len(*slept) != 0 || !strings.Contains(out, `"pending":"","reached":true,"status":"verified_pass"`) {
		t.Fatalf("exit %d slept %v: %s %s", c, *slept, out, e)
	}
}

// The time left is taken after the reads, so a read that crosses the deadline ends the wait at
// once (a failed read is returned, a good one is WAIT_TIMEOUT) instead of sleeping on and polling
// again.
func TestWaitReadCrossingTheDeadlineEndsTheWait(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	for _, tc := range []struct {
		name  string
		fails bool
		exit  int
		want  string
	}{{"a good read", false, 124, `"error_code":"WAIT_TIMEOUT"`}, {"a failed read", true, 1, "interrupted"}} {
		now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
		var slept []time.Duration
		w := &waiter{now: func() time.Time { return now }, sleep: func(d time.Duration) { now = now.Add(d); slept = append(slept, d) }}
		w.read = func(ctx context.Context, s *store.FSStore) (board.Board, error) {
			now = now.Add(3 * time.Second) // every read takes longer than the whole timeout
			if tc.fails {
				return board.Board{}, errors.New("read events.jsonl: interrupted")
			}
			return s.Board(ctx)
		}
		if c, out, e := waitRun(w, "p.a", "--until", "released", "--timeout", "2s", "--interval", "1s"); c != tc.exit || len(slept) != 0 || !strings.Contains(e, tc.want) {
			t.Errorf("%s: exit %d, want %d, slept %v: %s %s", tc.name, c, tc.exit, slept, out, e)
		}
	}
}

// An explicit empty --until is a value the contract names ("including empty"); only a missing
// --until gets the synopsis.
func TestWaitExplicitEmptyUntilNamesTheValue(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	want := `--until "" is not a task status; use one or more of queued,claimed,submitted,verified_pass,verified_fail,released,blocked,blocked_human,cancelled`
	for _, args := range [][]string{{"p.a", "--until", ""}, {"p.a", "--until="}, {"--until", "", "p.a"}} {
		w, slept := fakeWait()
		c, out, e := waitRun(w, args...)
		var got efkerr.Error
		dec := json.NewDecoder(strings.NewReader(e))
		if err := dec.Decode(&got); err != nil || dec.More() || c != 2 || out != "" || len(*slept) != 0 || got.Code != "USAGE" || got.Message != want {
			t.Errorf("%q: exit %d out %q slept %v: stderr is not exactly one JSON USAGE %q: %q", args, c, out, *slept, want, e)
		}
	}
}
