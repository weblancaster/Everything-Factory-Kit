package store

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func propose(id string) func(tx *Tx) error {
	return func(tx *Tx) error {
		_, err := tx.Emit("effect_proposed", eventlog.EffectData{EffectID: id, Kind: "k", NeedsYes: true})
		return err
	}
}

// Review #294-1: a snapshot that does not line up with the log is discarded and rebuilt.
func TestSnapshotNotAnchoredToLogIsRebuilt(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	if err := s.Mutate(ctx, Meta{Actor: human}, propose("e1")); err != nil {
		t.Fatal(err)
	}
	if err := s.Mutate(ctx, Meta{Actor: human}, queue("t1")); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	st, _ := os.Stat(filepath.Join(dir, "events.jsonl"))
	snap, _ := LoadSnapshot(dir, st.Size())
	// Forge: claim the snapshot is at seq 1 (so the reader still chains from a real hash) but
	// mark e1 approved; the hash recorded does not match the line ending at Offset.
	snap.Board.Effects["e1"].Status = board.EffectApproved
	snap.Hash = "forged"
	if err := SaveSnapshot(dir, snap); err != nil {
		t.Fatal(err)
	}
	b, err := Open(dir, Options{}).Board(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got := b.Effects["e1"].Status; got != board.EffectProposed {
		t.Fatalf("forged snapshot trusted: status %s", got)
	}
}

// Review #294-1: with VerifySnapshot (daemon start-up), a forged board under a correct anchor
// is detected by a full replay and replaced.
func TestVerifySnapshotRebuildsForgedBoard(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	_ = s.Mutate(ctx, Meta{Actor: human}, propose("e1"))
	_ = s.Close(ctx)
	st, _ := os.Stat(filepath.Join(dir, "events.jsonl"))
	snap, _ := LoadSnapshot(dir, st.Size())
	snap.Board.Effects["e1"].Status = board.EffectApproved
	_ = SaveSnapshot(dir, snap)
	fresh := Open(dir, Options{VerifySnapshot: true})
	b, err := fresh.Board(ctx)
	if err != nil || b.Effects["e1"].Status != board.EffectProposed {
		t.Fatalf("%v %+v", err, b.Effects["e1"])
	}
	if !fresh.SnapshotMismatch() {
		t.Fatal("mismatch not reported")
	}
}

// Review #294-2: after a failed append, later emits in the same Mutate must fail too, and the
// cached board must not have moved.
func TestFailedAppendPoisonsTransaction(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root ignores file modes")
	}
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	_ = s.Mutate(ctx, Meta{Actor: human}, propose("e1"))
	p := filepath.Join(dir, "events.jsonl")
	err := s.Mutate(ctx, Meta{Actor: human}, func(tx *Tx) error {
		_ = os.Chmod(p, 0o444)
		defer os.Chmod(p, 0o644)
		_, err1 := tx.Emit("effect_approved", eventlog.EffectData{EffectID: "e1"})
		if err1 == nil {
			t.Error("approve append should fail on read-only log")
		}
		if tx.Board.Effects["e1"].Status != board.EffectProposed {
			t.Errorf("board moved ahead of disk: %s", tx.Board.Effects["e1"].Status)
		}
		_, err2 := tx.Emit("effect_executed", eventlog.EffectData{EffectID: "e1"})
		if err2 == nil {
			t.Error("emit after a failed emit must fail")
		}
		return errors.Join(err1, err2)
	})
	if err == nil {
		t.Fatal("want error")
	}
	for _, e := range logEvents(t, dir) {
		if e.Type == "effect_executed" {
			t.Fatal("effect_executed written without approval")
		}
	}
}

// Review #294-3: the claim sweep must not consume the caller's op-id.
func TestSweepDoesNotConsumeOpID(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	s := Open(dir, Options{ClaimTTL: time.Minute})
	_ = s.Mutate(ctx, Meta{Actor: human, Now: clock}, queue("t1"))
	_ = s.Mutate(ctx, Meta{Actor: human, Now: clock}, func(tx *Tx) error {
		_, err := tx.Emit("claimed", eventlog.TaskRef{TaskID: "t1"})
		return err
	})
	now = now.Add(2 * time.Minute)
	boom := errors.New("boom")
	if err := s.Mutate(ctx, Meta{Actor: human, OpID: "op-x", Now: clock}, func(*Tx) error { return boom }); !errors.Is(err, boom) {
		t.Fatalf("got %v", err)
	}
	ran := false
	if err := s.Mutate(ctx, Meta{Actor: human, OpID: "op-x", Now: clock}, func(*Tx) error { ran = true; return nil }); err != nil {
		t.Fatal(err)
	}
	if !ran {
		t.Fatal("retry with same op-id was skipped as duplicate")
	}
}

// Review #294-4: emits are not rolled back; a retry with the same op-id is a no-op.
func TestPartialTransactionNotRolledBack(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	err := s.Mutate(ctx, Meta{Actor: human, OpID: "op-p"}, func(tx *Tx) error {
		if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "a"}); err != nil {
			return err
		}
		_, err := tx.Emit("submitted", eventlog.TaskRef{TaskID: "a"}) // illegal
		return err
	})
	if err == nil {
		t.Fatal("want error")
	}
	es := logEvents(t, dir)
	if len(es) != 1 || es[0].Type != "task_queued" {
		t.Fatalf("%+v", es)
	}
	b, _ := s.Board(ctx)
	if _, dup := b.OpIDs["op-p"]; !dup {
		t.Fatal("op-id of the written emit should be recorded (retry is a no-op)")
	}
}

// Review #294-6: a process killed while holding the lock does not wedge the store.
func TestKilledLockHolderReleasesLock(t *testing.T) {
	if os.Getenv("EFK_STORE_CHILD") != "" {
		dir := os.Getenv("EFK_STORE_CHILD")
		s := Open(dir, Options{})
		for i := 0; ; i++ {
			_ = s.Mutate(context.Background(), Meta{Actor: human}, func(tx *Tx) error {
				_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "c" + strconv.Itoa(i)})
				time.Sleep(5 * time.Millisecond) // widen the window where the lock is held
				return err
			})
		}
	}
	if testing.Short() {
		t.Skip("subprocess")
	}
	dir := t.TempDir()
	cmd := exec.Command(os.Args[0], "-test.run=^TestKilledLockHolderReleasesLock$")
	cmd.Env = append(os.Environ(), "EFK_STORE_CHILD="+dir)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		if st, err := os.Stat(filepath.Join(dir, "events.jsonl")); err == nil && st.Size() > 0 {
			break
		}
		if time.Now().After(deadline) {
			_ = cmd.Process.Kill()
			t.Fatal("child never wrote")
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	t.Setenv("EFK_LOCK_WAIT_MS", "2000")
	if err := Open(dir, Options{}).Mutate(context.Background(), Meta{Actor: human}, queue("after")); err != nil {
		t.Fatalf("store wedged after kill: %v", err)
	}
	logEvents(t, dir) // chain still verifies
}

// Review #294-7: Tail starts from the cached offset when afterSeq is at or past it.
func TestTailFromCachedOffset(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	for i := 0; i < 50; i++ {
		_ = s.Mutate(ctx, Meta{Actor: human}, queue(strconv.Itoa(i)))
	}
	b, _ := s.Board(ctx)
	before := s.BytesRead()
	_ = Open(dir, Options{}).Mutate(ctx, Meta{Actor: human}, queue("x")) // another process appends
	var seqs []uint64
	if err := s.Tail(ctx, b.HeadSeq, func(e eventlog.Event) error { seqs = append(seqs, e.Seq); return nil }); err != nil {
		t.Fatal(err)
	}
	if len(seqs) != 1 || seqs[0] != b.HeadSeq+1 {
		t.Fatalf("%v", seqs)
	}
	if s.TailBytesRead() > 4096 {
		t.Fatalf("Tail re-read %d bytes (before=%d)", s.TailBytesRead(), before)
	}
}

// Review #294-5: a failed Apply leaves the board exactly as it was.
func TestApplyAtomicOnError(t *testing.T) {
	base := board.New()
	base.Tasks["t1"] = &board.Task{TaskID: "t1", Status: board.StatusQueued}
	base.Effects["e1"] = &board.Effect{EffectID: "e1", Status: board.EffectProposed, NeedsYes: true}
	base.Plans["p1"] = &board.Plan{PlanID: "p1", Status: "draft"}
	bad := []struct {
		typ  string
		data any
	}{
		{"submitted", eventlog.TaskRef{TaskID: "t1"}},
		{"task_queued", eventlog.TaskRef{TaskID: "t1"}},
		{"claimed", eventlog.TaskRef{TaskID: "nope"}},
		{"effect_executed", eventlog.EffectData{EffectID: "e1"}},
		{"effect_proposed", eventlog.EffectData{EffectID: "e1"}},
		{"effect_denied", eventlog.EffectData{EffectID: "zz"}},
		{"plan_reviewed", eventlog.PlanData{PlanID: "zz"}},
		{"kit_installed", eventlog.KitData{}},
		{"bogus_event", nil},
	}
	for _, r := range bad {
		b := base.Clone()
		raw, _ := json.Marshal(r.data)
		e := eventlog.Event{V: 3, Seq: 9, Type: r.typ, Data: raw, OpID: "op"}
		if err := board.Apply(&b, e); err == nil {
			t.Errorf("%s: want error", r.typ)
			continue
		}
		if !reflect.DeepEqual(b, base) {
			t.Errorf("%s: board changed on error", r.typ)
		}
	}
}
