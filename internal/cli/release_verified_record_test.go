package cli

import (
	"context"
	"encoding/json"
	"slices"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// release uses the verified_pass of this task, this run and this sha, and no other: the real
// record `efk verify` wrote is found for the task as it is on the board, and for none that differs
// in the task id, the run id or the verified sha.
func TestVerifiedRecordMatchesTaskRunAndSha(t *testing.T) {
	branchRelease(t, `{"summary":"s","branch":"efk/t1"}`)
	tk := task(t, "t1")
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	for _, c := range []struct {
		name string
		t    board.Task
		want bool
	}{
		{"same", board.Task{TaskID: "t1", RunID: tk.RunID, VerifiedSHA: tk.VerifiedSHA}, true},
		{"other task", board.Task{TaskID: "t2", RunID: tk.RunID, VerifiedSHA: tk.VerifiedSHA}, false},
		{"other run", board.Task{TaskID: "t1", RunID: "r-other", VerifiedSHA: tk.VerifiedSHA}, false},
		{"other sha", board.Task{TaskID: "t1", RunID: tk.RunID, VerifiedSHA: "deadbeef"}, false},
	} {
		got, err := verifiedRecord(ctx, s, &c.t)
		if err != nil || (got != nil) != c.want {
			t.Errorf("%s: record %v err %v, want found=%v", c.name, got, err, c.want)
		}
	}
}

// tailStore replays a fixed event log: verifiedRecord reads the log through Tail and through
// nothing else, so any other Store method (the embedded interface is nil) would panic.
type tailStore struct {
	store.Store
	events []eventlog.Event
}

func (s tailStore) Tail(_ context.Context, after uint64, fn func(eventlog.Event) error) error {
	for _, e := range s.events {
		if e.Seq <= after {
			continue
		}
		if err := fn(e); err != nil {
			return err
		}
	}
	return nil
}

// recordedEvent is event number seq of type typ, carrying d as its data.
func recordedEvent(t *testing.T, seq uint64, typ string, d eventlog.RunData) eventlog.Event {
	t.Helper()
	b, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	return eventlog.Event{Seq: seq, Type: typ, Data: b}
}

// When the log holds two verified_pass records for one task, run and sha, the later one is what
// EFK recorded last, so it is the one the PR body shows: whatever events of other tasks and other
// shas sit between and after the two.
func TestVerifiedRecordTheLastVerifiedPassWins(t *testing.T) {
	ref := eventlog.TaskRef{TaskID: "t1", RunID: "r1"}
	s := tailStore{events: []eventlog.Event{
		recordedEvent(t, 1, "verified_pass", eventlog.RunData{TaskRef: ref, VerifiedSHA: "abc", GateNames: []string{"first"}}),
		recordedEvent(t, 2, "verified_pass", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t2", RunID: "r1"}, VerifiedSHA: "abc", GateNames: []string{"other task"}}),
		recordedEvent(t, 3, "verified_pass", eventlog.RunData{TaskRef: ref, VerifiedSHA: "abc", GateNames: []string{"second"}}),
		recordedEvent(t, 4, "verified_pass", eventlog.RunData{TaskRef: ref, VerifiedSHA: "def", GateNames: []string{"other sha"}}),
	}}
	got, err := verifiedRecord(context.Background(), s, &board.Task{TaskID: "t1", RunID: "r1", VerifiedSHA: "abc"})
	if err != nil {
		t.Fatal(err)
	}
	if got == nil || !slices.Equal(got.GateNames, []string{"second"}) {
		t.Fatalf("record %+v, want the later verified_pass (gate_names [second])", got)
	}
}

// verified_fail records a failure, never a verification: only verified_pass is used, even when a
// verified_fail names the same task, run and sha, whether it comes before or after the pass or is
// the only record.
func TestVerifiedRecordNeverUsesAVerifiedFail(t *testing.T) {
	ref := eventlog.TaskRef{TaskID: "t1", RunID: "r1"}
	pass := func(seq uint64) eventlog.Event {
		return recordedEvent(t, seq, "verified_pass", eventlog.RunData{TaskRef: ref, VerifiedSHA: "abc", GateNames: []string{"pass"}})
	}
	fail := func(seq uint64) eventlog.Event {
		return recordedEvent(t, seq, "verified_fail", eventlog.RunData{TaskRef: ref, VerifiedSHA: "abc", ErrorCode: "GATE_FAILED", GateNames: []string{"fail"}})
	}
	for _, c := range []struct {
		name   string
		events []eventlog.Event
		want   []string // gate_names of the record; nil = no record
	}{
		{"a verified_fail alone", []eventlog.Event{fail(1)}, nil},
		{"a verified_fail after the verified_pass", []eventlog.Event{pass(1), fail(2)}, []string{"pass"}},
		{"a verified_fail before the verified_pass", []eventlog.Event{fail(1), pass(2)}, []string{"pass"}},
	} {
		got, err := verifiedRecord(context.Background(), tailStore{events: c.events}, &board.Task{TaskID: "t1", RunID: "r1", VerifiedSHA: "abc"})
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if (got == nil) != (c.want == nil) || (got != nil && !slices.Equal(got.GateNames, c.want)) {
			t.Errorf("%s: record %+v, want gate_names %v", c.name, got, c.want)
		}
	}
}
