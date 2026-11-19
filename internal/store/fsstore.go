package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
)

type Options struct {
	// ClaimTTL expires claims older than this at the start of every Mutate. 0 disables the sweep.
	ClaimTTL time.Duration

	// VerifySnapshot replays the whole log on first load and compares it with the snapshot
	// board; on mismatch the replayed board wins. Long-lived processes (daemon) and
	// approval/execution paths set it.
	VerifySnapshot bool

	// noSync skips the per-event fsync. Unexported on purpose: only this package's
	// benchmarks set it, to report mutation cost without the one fsync.
	noSync bool
}

// Snapshot cadence: save when the tail since the last snapshot reaches either bound,
// and on Close. A fresh process therefore re-reads at most ~snapshotMaxBytes.
const (
	snapshotEveryEvents = 256
	snapshotMaxBytes    = 1 << 20
)

// FSStore keeps events.jsonl, snapshot.json and board.lock in Dir.
type FSStore struct {
	Dir  string
	opts Options

	mu        sync.Mutex
	cache     *Snapshot // board at cache.Offset; owned by this store
	lastSaved uint64    // seq of the last saved/loaded snapshot
	savedOff  int64     // log offset of that snapshot
	bytesRead int64
	tailRead  int64
	mismatch  bool
}

// SnapshotMismatch reports whether a loaded snapshot disagreed with the log and was discarded.
func (s *FSStore) SnapshotMismatch() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mismatch
}

// TailBytesRead is the number of log bytes read by Tail (test/diagnostic hook).
func (s *FSStore) TailBytesRead() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.tailRead
}

func Open(dir string, o Options) *FSStore { return &FSStore{Dir: dir, opts: o} }

func (s *FSStore) logPath() string { return filepath.Join(s.Dir, "events.jsonl") }

// BytesRead is the number of event-log bytes read by this store (test/diagnostic hook).
func (s *FSStore) BytesRead() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bytesRead
}

func lockWait() time.Duration {
	d := 30 * time.Second
	if v, err := strconv.Atoi(os.Getenv("EFK_LOCK_WAIT_MS")); err == nil {
		d = time.Duration(v) * time.Millisecond
	}
	return min(max(d, time.Second), 300*time.Second)
}

// catchUp brings s.cache to the end of the log. Caller holds s.mu.
func (s *FSStore) catchUp(ctx context.Context) error {
	st, err := os.Stat(s.logPath())
	size := int64(0)
	switch {
	case err == nil:
		size = st.Size()
	case !errors.Is(err, os.ErrNotExist):
		return err
	}
	if s.cache != nil && s.cache.Offset > size {
		s.cache = nil
	}
	if s.cache == nil {
		snap, err := LoadSnapshot(s.Dir, size)
		if err != nil {
			return err
		}
		if snap, err = s.checkSnapshot(ctx, snap); err != nil {
			return logErr(err)
		}
		s.cache, s.lastSaved, s.savedOff = &snap, snap.Seq, snap.Offset
	}
	c := s.cache
	err = eventlog.ReadFrom(ctx, s.logPath(), c.Offset, c.Hash, c.Seq, func(e eventlog.Event, next int64) error {
		if err := board.Apply(&c.Board, e); err != nil {
			return efkerr.New("EVENT_LOG_CORRUPT", err.Error())
		}
		s.bytesRead += next - c.Offset
		c.Seq, c.Offset, c.Hash = e.Seq, next, e.Hash
		return nil
	})
	if err != nil {
		s.cache = nil
		return logErr(err)
	}
	return nil
}

// checkSnapshot anchors snap to the log: the line ending at snap.Offset must carry snap.Seq and
// snap.Hash, and the board head must agree. A snapshot that doesn't line up is only a stale or
// forged cache, so it is discarded and the board is rebuilt from the log. With
// Options.VerifySnapshot the board itself is also checked against a full replay.
func (s *FSStore) checkSnapshot(ctx context.Context, snap Snapshot) (Snapshot, error) {
	if snap.Offset == 0 && snap.Seq == 0 {
		return snap, nil
	}
	e, err := lineEndingAt(s.logPath(), snap.Offset)
	if err != nil || e.Seq != snap.Seq || e.Hash != snap.Hash ||
		snap.Board.HeadSeq != snap.Seq || snap.Board.HeadHash != snap.Hash {
		s.mismatch = true
		return emptySnapshot(), nil
	}
	if !s.opts.VerifySnapshot {
		return snap, nil
	}
	replayed := emptySnapshot()
	err = eventlog.ReadFrom(ctx, s.logPath(), 0, "", 0, func(e eventlog.Event, next int64) error {
		if next > snap.Offset {
			return errStop
		}
		if err := board.Apply(&replayed.Board, e); err != nil {
			return efkerr.New("EVENT_LOG_CORRUPT", err.Error())
		}
		replayed.Seq, replayed.Offset, replayed.Hash = e.Seq, next, e.Hash
		return nil
	})
	if err != nil && !errors.Is(err, errStop) {
		return Snapshot{}, err
	}
	a, _ := json.Marshal(replayed)
	b, _ := json.Marshal(snap)
	if string(a) != string(b) {
		s.mismatch = true
	}
	return replayed, nil
}

var errStop = errors.New("stop")

func logErr(err error) error {
	switch {
	case errors.Is(err, eventlog.ErrChain):
		return efkerr.New("EVENT_LOG_TAMPERED", err.Error())
	case errors.Is(err, eventlog.ErrFormatNewer):
		return efkerr.New("FORMAT_NEWER", err.Error())
	case errors.Is(err, eventlog.ErrCorrupt):
		return efkerr.New("EVENT_LOG_CORRUPT", err.Error())
	}
	return err
}

// Board returns a copy of the current board. It does not take the lock.
func (s *FSStore) Board(ctx context.Context) (board.Board, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.catchUp(ctx); err != nil {
		return board.Board{}, err
	}
	return s.cache.Board.Clone(), nil
}

// Tail calls fn for every event with Seq > afterSeq. When afterSeq is at or past this store's
// cached head it starts from the cached offset instead of re-reading the whole log.
func (s *FSStore) Tail(ctx context.Context, afterSeq uint64, fn func(eventlog.Event) error) error {
	var off int64
	var prevHash string
	var prevSeq uint64
	s.mu.Lock()
	if c := s.cache; c != nil && afterSeq >= c.Seq {
		off, prevHash, prevSeq = c.Offset, c.Hash, c.Seq
	}
	s.mu.Unlock()
	from := off
	return logErr(eventlog.ReadFrom(ctx, s.logPath(), off, prevHash, prevSeq, func(e eventlog.Event, next int64) error {
		s.mu.Lock()
		s.tailRead += next - from
		s.mu.Unlock()
		from = next
		if e.Seq <= afterSeq {
			return nil
		}
		return fn(e)
	}))
}

// Mutate runs fn under the board lock. Every Emit is reduced before it is written,
// so illegal transitions never reach disk.
//
// Emits are NOT rolled back: each successful Emit is durable at once. If fn emits A and
// then B fails (or fn returns an error), A stays in the log and m.OpID is recorded by A,
// so a retry with the same op-id is a no-op. Callers that need all-or-nothing must
// validate before the first Emit. After any Emit fails, every later Emit in the same
// Mutate fails too, and tx.Board is reloaded from disk.
func (s *FSStore) Mutate(ctx context.Context, m Meta, fn func(tx *Tx) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(s.Dir, 0o755); err != nil {
		return err
	}
	lctx, cancel := context.WithTimeout(ctx, lockWait())
	l, err := lock.Acquire(lctx, filepath.Join(s.Dir, "board.lock"))
	cancel()
	if err != nil {
		return err
	}
	defer l.Release()

	if err := s.catchUp(ctx); err != nil {
		return err
	}
	if m.OpID != "" {
		if _, dup := s.cache.Board.OpIDs[m.OpID]; dup {
			return nil
		}
	}
	now := time.Now().UTC()
	if m.Now != nil {
		now = m.Now().UTC()
	}
	c := s.cache
	tx := &Tx{Now: now}
	var failed error
	emitAs := func(actor eventlog.Actor, opID, typ string, data any) (eventlog.Event, error) {
		if failed != nil {
			return eventlog.Event{}, fmt.Errorf("earlier emit in this transaction failed: %w", failed)
		}
		var raw json.RawMessage
		if data != nil {
			b, err := json.Marshal(data)
			if err != nil {
				return eventlog.Event{}, err
			}
			if string(b) != "{}" && string(b) != "null" {
				raw = b
			}
		}
		e := eventlog.Event{V: 3, Seq: c.Seq + 1, TS: now, Type: typ, StateVersion: c.Board.StateVersion,
			Actor: actor, OpID: opID, Data: raw}
		if !eventlog.NonMutating[typ] {
			e.StateVersion = e.Seq
		}
		if err := eventlog.Seal(&e, c.Hash); err != nil {
			return eventlog.Event{}, err
		}
		if err := board.Apply(&c.Board, e); err != nil { // atomic: board unchanged on error
			return eventlog.Event{}, err
		}
		appendFn := eventlog.Append
		if s.opts.noSync {
			appendFn = eventlog.AppendNoSync
		}
		off, err := appendFn(ctx, s.logPath(), &e, c.Hash)
		if err != nil {
			// The in-memory board is now ahead of disk: poison the transaction and reload
			// tx.Board from the log so fn can't act on state that was never written.
			failed = err
			s.cache = nil
			if cerr := s.catchUp(ctx); cerr == nil {
				tx.Board = s.cache.Board
			} else {
				tx.Board = board.New()
			}
			return eventlog.Event{}, err
		}
		c.Seq, c.Offset, c.Hash = e.Seq, off, e.Hash
		tx.Board = c.Board
		return e, nil
	}
	tx.emit = func(typ string, data any) (eventlog.Event, error) { return emitAs(m.Actor, m.OpID, typ, data) }
	tx.Board = c.Board

	if m.ExpectVersion != nil && *m.ExpectVersion != c.Board.StateVersion {
		if _, err := emitAs(m.Actor, m.OpID, "conflict_rejected", nil); err != nil {
			return err
		}
		s.maybeSave()
		return efkerr.New("STATE_VERSION_CONFLICT", "expected state_version "+
			strconv.FormatUint(*m.ExpectVersion, 10)+", board is at "+strconv.FormatUint(c.Board.StateVersion, 10))
	}
	if err := s.sweepClaims(now, emitAs); err != nil {
		return err
	}
	ferr := fn(tx)
	if s.cache != nil {
		s.maybeSave()
	}
	return ferr
}

var systemActor = eventlog.Actor{Kind: "system", ID: "efk"}

// sweepClaims emits claim_expired as the system with no op-id: the caller's op-id must only be
// consumed by the caller's own events, or a failed callback would look done on retry.
func (s *FSStore) sweepClaims(now time.Time, emitAs func(eventlog.Actor, string, string, any) (eventlog.Event, error)) error {
	if s.opts.ClaimTTL <= 0 {
		return nil
	}
	cutoff := now.Add(-s.opts.ClaimTTL).Unix()
	var expired []string
	for id, t := range s.cache.Board.Tasks {
		if t.Status == board.StatusClaimed && t.ClaimedAtUnix < cutoff {
			expired = append(expired, id)
		}
	}
	for _, id := range expired {
		if _, err := emitAs(systemActor, "", "claim_expired", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id}, ErrorCode: "CLAIM_EXPIRED"}); err != nil {
			return err
		}
	}
	return nil
}

// maybeSave writes a snapshot once the unsnapshotted tail reaches snapshotEveryEvents
// events or snapshotMaxBytes bytes. A failed save only costs a longer replay next
// time, so its error is ignored. Caller holds s.mu.
func (s *FSStore) maybeSave() {
	if s.cache.Seq-s.lastSaved < snapshotEveryEvents && s.cache.Offset-s.savedOff < snapshotMaxBytes {
		return
	}
	s.save()
}

func (s *FSStore) save() {
	if s.cache == nil || s.cache.Seq == s.lastSaved {
		return
	}
	if SaveSnapshot(s.Dir, *s.cache) == nil {
		s.lastSaved, s.savedOff = s.cache.Seq, s.cache.Offset
	}
}

// Close saves a snapshot of any unsnapshotted tail (clean shutdown). It takes the
// board lock so it never writes a snapshot behind another process's appends.
func (s *FSStore) Close(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cache == nil || s.cache.Seq == s.lastSaved {
		return nil
	}
	lctx, cancel := context.WithTimeout(ctx, lockWait())
	l, err := lock.Acquire(lctx, filepath.Join(s.Dir, "board.lock"))
	cancel()
	if err != nil {
		return err
	}
	defer l.Release()
	if err := s.catchUp(ctx); err != nil {
		return err
	}
	if s.cache.Seq == s.lastSaved {
		return nil
	}
	if err := SaveSnapshot(s.Dir, *s.cache); err != nil {
		return err
	}
	s.lastSaved, s.savedOff = s.cache.Seq, s.cache.Offset
	return nil
}
