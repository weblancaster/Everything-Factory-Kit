package eventlog

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
)

var (
	ErrCorrupt = errors.New("EVENT_LOG_CORRUPT")
	ErrChain   = errors.New("EVENT_LOG_TAMPERED")
)

// ReadFrom streams events from byte offset off. prevHash = Hash of the event before off ("" at 0).
// Memory is bounded by the longest line. A torn trailing line (no newline) is ignored.
func ReadFrom(ctx context.Context, path string, off int64, prevHash string, fn func(e Event, next int64) error) error {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Seek(off, io.SeekStart); err != nil {
		return err
	}
	r := bufio.NewReaderSize(f, 64*1024)
	pos, last := off, uint64(0)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		b, rerr := r.ReadBytes('\n')
		if len(b) > 0 && b[len(b)-1] != '\n' {
			return nil // torn trailing write; Append truncates it
		}
		start := pos
		pos += int64(len(b))
		if len(b) > 1 {
			var e Event
			if json.Unmarshal(b, &e) != nil || e.V != 3 {
				return fmt.Errorf("%w: at byte %d", ErrCorrupt, start)
			}
			if last != 0 && e.Seq != last+1 {
				return fmt.Errorf("%w: seq %d after %d", ErrCorrupt, e.Seq, last)
			}
			if !VerifyLink(e, prevHash) {
				return fmt.Errorf("%w: seq %d", ErrChain, e.Seq)
			}
			last, prevHash = e.Seq, e.Hash
			if err := fn(e, pos); err != nil {
				return err
			}
		}
		if rerr == io.EOF {
			return nil
		}
		if rerr != nil {
			return rerr
		}
	}
}
