// Package store persists the board as an event log plus a snapshot, under an OS lock.
package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

const snapshotFile = "snapshot.json"

type Snapshot struct {
	Seq    uint64      `json:"seq"`
	Offset int64       `json:"offset"`
	Hash   string      `json:"hash"`
	Board  board.Board `json:"board"`
}

func emptySnapshot() Snapshot { return Snapshot{Board: board.New()} }

// LoadSnapshot returns the snapshot in dir, or an empty one if missing or Offset > logSize.
func LoadSnapshot(dir string, logSize int64) (Snapshot, error) {
	b, err := os.ReadFile(filepath.Join(dir, snapshotFile))
	if errors.Is(err, os.ErrNotExist) {
		return emptySnapshot(), nil
	}
	if err != nil {
		return Snapshot{}, err
	}
	s := emptySnapshot()
	if err := json.Unmarshal(b, &s); err != nil {
		return emptySnapshot(), nil // a bad snapshot is only a cache; rebuild from the log
	}
	if s.Offset > logSize {
		return emptySnapshot(), nil
	}
	fillMaps(&s.Board)
	return s, nil
}

// SaveSnapshot writes dir/snapshot.json atomically (.tmp + fsync + rename).
func SaveSnapshot(dir string, s Snapshot) error {
	b, err := json.Marshal(s)
	if err != nil {
		return err
	}
	p := filepath.Join(dir, snapshotFile)
	f, err := os.Create(p + ".tmp")
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(p+".tmp", p)
}

func fillMaps(b *board.Board) {
	n := board.New()
	if b.Plans == nil {
		b.Plans = n.Plans
	}
	if b.Tasks == nil {
		b.Tasks = n.Tasks
	}
	if b.Effects == nil {
		b.Effects = n.Effects
	}
	if b.Loops == nil {
		b.Loops = n.Loops
	}
	if b.Kit == nil {
		b.Kit = n.Kit
	}
	if b.Candidates == nil {
		b.Candidates = n.Candidates
	}
	if b.OpIDs == nil {
		b.OpIDs = n.OpIDs
	}
}

// lineEndingAt parses the complete log line that ends exactly at off (off includes its newline).
func lineEndingAt(path string, off int64) (eventlog.Event, error) {
	f, err := os.Open(path)
	if err != nil {
		return eventlog.Event{}, err
	}
	defer f.Close()
	const win = 64 << 10
	var line []byte
	end := off
	for {
		n := min(end, win)
		buf := make([]byte, n)
		if _, err := f.ReadAt(buf, end-n); err != nil {
			return eventlog.Event{}, err
		}
		line = append(buf, line...)
		body := line[:len(line)-1]
		if len(line) == 0 || line[len(line)-1] != '\n' {
			return eventlog.Event{}, errors.New("offset is not a line end")
		}
		if i := bytes.LastIndexByte(body, '\n'); i >= 0 {
			line = body[i+1:]
			break
		}
		end -= n
		if end == 0 {
			line = body
			break
		}
	}
	var e eventlog.Event
	if err := json.Unmarshal(line, &e); err != nil {
		return eventlog.Event{}, err
	}
	return e, nil
}
