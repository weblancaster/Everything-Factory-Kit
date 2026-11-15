package store

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

var human = eventlog.Actor{Kind: "human", ID: "u"}

func queue(id string) func(tx *Tx) error {
	return func(tx *Tx) error {
		_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: id, PlanID: "p"})
		return err
	}
}

func logEvents(t *testing.T, dir string) []eventlog.Event {
	t.Helper()
	var es []eventlog.Event
	if err := eventlog.ReadFrom(context.Background(), filepath.Join(dir, "events.jsonl"), 0, "", 0, func(e eventlog.Event, _ int64) error {
		es = append(es, e)
		return nil
	}); err != nil {
		t.Fatalf("chain: %v", err)
	}
	return es
}

func TestMutateAndBoard(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	if err := s.Mutate(ctx, Meta{Actor: human, OpID: "o1"}, queue("t1")); err != nil {
		t.Fatal(err)
	}
	b, err := Open(dir, Options{}).Board(ctx) // fresh process view
	if err != nil || b.Tasks["t1"].Status != board.StatusQueued || b.StateVersion != 1 {
		t.Fatalf("%v %+v", err, b)
	}
	es := logEvents(t, dir)
	if len(es) != 1 || es[0].OpID != "o1" || es[0].Actor != human || es[0].StateVersion != 1 {
		t.Fatalf("%+v", es)
	}
}

func TestReadsPerMutationBounded(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	var maxRead, total int64
	for i := 0; i < 1000; i++ {
		s := Open(dir, Options{}) // new store each time = new CLI process
		if err := s.Mutate(ctx, Meta{Actor: human}, queue(fmt.Sprint("t", i))); err != nil {
			t.Fatal(err)
		}
		r := s.BytesRead()
		total += r
		maxRead = max(maxRead, r)
	}
	st, _ := os.Stat(filepath.Join(dir, "events.jsonl"))
	t.Logf("log %d bytes; re-read max %d bytes/mutation, total %d over 1000 fresh-store mutations", st.Size(), maxRead, total)
	if maxRead > snapshotMaxBytes {
		t.Fatalf("max re-read %d > %d", maxRead, snapshotMaxBytes)
	}
}

func TestSnapshotCadenceAndClose(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	snapSeq := func() uint64 {
		st, _ := os.Stat(filepath.Join(dir, "events.jsonl"))
		snap, _ := LoadSnapshot(dir, st.Size())
		return snap.Seq
	}
	for i := 0; i < snapshotEveryEvents-1; i++ {
		_ = s.Mutate(ctx, Meta{Actor: human}, queue(fmt.Sprint("t", i)))
	}
	if got := snapSeq(); got != 0 {
		t.Fatalf("snapshot at %d before cadence", got)
	}
	_ = s.Mutate(ctx, Meta{Actor: human}, queue("last"))
	if got := snapSeq(); got != snapshotEveryEvents {
		t.Fatalf("snapshot seq %d, want %d", got, snapshotEveryEvents)
	}
	_ = s.Mutate(ctx, Meta{Actor: human}, queue("tail"))
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if got := snapSeq(); got != snapshotEveryEvents+1 {
		t.Fatalf("after Close snapshot seq %d", got)
	}
	fresh := Open(dir, Options{})
	b, err := fresh.Board(ctx)
	if err != nil || len(b.Tasks) != snapshotEveryEvents+1 || fresh.BytesRead() != 0 {
		t.Fatalf("%v tasks=%d read=%d", err, len(b.Tasks), fresh.BytesRead())
	}
}

func TestSnapshotByteBound(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{noSync: true})
	big := strings.Repeat("x", 64<<10) // ~64 KB per event → byte bound hits before 256 events
	n := 0
	for ; n < 40; n++ {
		if err := s.Mutate(ctx, Meta{Actor: human}, func(tx *Tx) error {
			_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: fmt.Sprint("t", n), PlanID: big})
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	st, _ := os.Stat(filepath.Join(dir, "events.jsonl"))
	snap, _ := LoadSnapshot(dir, st.Size())
	if snap.Seq == 0 || st.Size()-snap.Offset >= snapshotMaxBytes {
		t.Fatalf("snap seq %d, tail %d bytes", snap.Seq, st.Size()-snap.Offset)
	}
}

func TestDuplicateOpID(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	for i := 0; i < 2; i++ {
		if err := s.Mutate(ctx, Meta{Actor: human, OpID: "same"}, queue(fmt.Sprint("t", i))); err != nil {
			t.Fatal(err)
		}
	}
	if es := logEvents(t, dir); len(es) != 1 {
		t.Fatalf("%d events", len(es))
	}
}

func TestStaleVersion(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	_ = s.Mutate(ctx, Meta{Actor: human}, queue("t1"))
	_ = s.Mutate(ctx, Meta{Actor: human}, queue("t2"))
	v := uint64(1)
	called := false
	err := s.Mutate(ctx, Meta{Actor: human, ExpectVersion: &v}, func(tx *Tx) error { called = true; return nil })
	var e *efkerr.Error
	if !errors.As(err, &e) || e.Code != "STATE_VERSION_CONFLICT" || called {
		t.Fatalf("%v called=%v", err, called)
	}
	es := logEvents(t, dir)
	if len(es) != 3 || es[2].Type != "conflict_rejected" {
		t.Fatalf("%+v", es)
	}
	b, _ := s.Board(ctx)
	if b.StateVersion != 2 {
		t.Fatalf("version %d", b.StateVersion)
	}
}

func TestConcurrentMutations(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	var wg sync.WaitGroup
	errs := make(chan error, 400)
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			s := Open(dir, Options{}) // separate stores contend on the OS lock
			for i := 0; i < 50; i++ {
				if err := s.Mutate(ctx, Meta{Actor: human}, queue(fmt.Sprintf("g%d-%d", g, i))); err != nil {
					errs <- err
				}
			}
		}(g)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	es := logEvents(t, dir)
	if len(es) != 400 {
		t.Fatalf("%d events", len(es))
	}
	for i, e := range es {
		if e.Seq != uint64(i+1) {
			t.Fatalf("seq %d at %d", e.Seq, i)
		}
	}
}

func TestIllegalTransitionNotAppended(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	_ = s.Mutate(ctx, Meta{Actor: human}, queue("t1"))
	err := s.Mutate(ctx, Meta{Actor: human}, func(tx *Tx) error {
		_, err := tx.Emit("submitted", eventlog.TaskRef{TaskID: "t1"})
		return err
	})
	if err == nil {
		t.Fatal("want error")
	}
	if es := logEvents(t, dir); len(es) != 1 {
		t.Fatalf("%d events", len(es))
	}
}

func TestClaimExpirySweep(t *testing.T) {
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
	if err := s.Mutate(ctx, Meta{Actor: human, Now: clock}, func(tx *Tx) error {
		if st := tx.Board.Tasks["t1"].Status; st != board.StatusQueued {
			return fmt.Errorf("status %s", st)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	es := logEvents(t, dir)
	if es[len(es)-1].Type != "claim_expired" || es[len(es)-1].Actor.Kind != "system" {
		t.Fatalf("%+v", es[len(es)-1])
	}
}

func TestTail(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := Open(dir, Options{})
	for i := 0; i < 3; i++ {
		_ = s.Mutate(ctx, Meta{Actor: human}, queue(fmt.Sprint("t", i)))
	}
	var seqs []uint64
	if err := s.Tail(ctx, 1, func(e eventlog.Event) error { seqs = append(seqs, e.Seq); return nil }); err != nil {
		t.Fatal(err)
	}
	if len(seqs) != 2 || seqs[0] != 2 {
		t.Fatalf("%v", seqs)
	}
}

func TestTamperedLogRefusesMutation(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	_ = Open(dir, Options{}).Mutate(ctx, Meta{Actor: human}, queue("t1"))
	p := filepath.Join(dir, "events.jsonl")
	b, _ := os.ReadFile(p)
	_ = os.WriteFile(p, []byte(string(b[:len(b)-3])+"x}\n"), 0o644)
	_ = os.Remove(filepath.Join(dir, "snapshot.json"))
	err := Open(dir, Options{}).Mutate(ctx, Meta{Actor: human}, queue("t2"))
	var e *efkerr.Error
	if !errors.As(err, &e) || (e.Code != "EVENT_LOG_CORRUPT" && e.Code != "EVENT_LOG_TAMPERED") {
		t.Fatalf("got %v", err)
	}
}

// seedLog writes n events (n/4 tasks through queued→claimed→submitted→verified_pass) directly,
// without per-event fsync, so benchmark setup is fast.
func seedLog(tb testing.TB, dir string, n int) {
	tb.Helper()
	f, err := os.Create(filepath.Join(dir, "events.jsonl"))
	if err != nil {
		tb.Fatal(err)
	}
	w := bufio.NewWriterSize(f, 1<<20)
	steps := []string{"task_queued", "claimed", "submitted", "verified_pass"}
	prev := ""
	ts := time.Unix(1, 0).UTC()
	for i := 1; i <= n; i++ {
		data, _ := json.Marshal(eventlog.TaskRef{TaskID: fmt.Sprint("t", (i-1)/4), PlanID: "p"})
		e := eventlog.Event{V: 3, Seq: uint64(i), TS: ts, Type: steps[(i-1)%4], StateVersion: uint64(i), Actor: human, Data: data}
		if err := eventlog.Seal(&e, prev); err != nil {
			tb.Fatal(err)
		}
		b, _ := json.Marshal(e)
		_, _ = w.Write(append(b, '\n'))
		prev = e.Hash
	}
	if err := w.Flush(); err != nil {
		tb.Fatal(err)
	}
	_ = f.Close()
}

func benchMutate(b *testing.B, o Options, fresh bool) {
	ctx := context.Background()
	dir := b.TempDir()
	seedLog(b, dir, 100000)
	s := Open(dir, o)
	if err := s.Mutate(ctx, Meta{Actor: human}, queue("warm")); err != nil {
		b.Fatal(err)
	}
	if err := s.Close(ctx); err != nil { // clean shutdown → snapshot at head
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if fresh {
			s = Open(dir, o)
		}
		if err := s.Mutate(ctx, Meta{Actor: human}, queue(fmt.Sprint("n", i))); err != nil {
			b.Fatal(err)
		}
	}
}

// BenchmarkMutateAt100k: long-lived store (daemon) against a 100,000-event log, with the fsync.
func BenchmarkMutateAt100k(b *testing.B) { benchMutate(b, Options{}, false) }

// BenchmarkMutateAt100kNoFsync: same, excluding the single per-event fsync. Budget < 5 ms/op.
func BenchmarkMutateAt100kNoFsync(b *testing.B) { benchMutate(b, Options{noSync: true}, false) }

// BenchmarkMutateAt100kCold: fresh store per op (short CLI call: snapshot load + ≤1 MB tail).
func BenchmarkMutateAt100kCold(b *testing.B) { benchMutate(b, Options{}, true) }
