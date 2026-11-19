package eventlog

import (
	"bufio"
	"bytes"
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

// ReadFrom streams events from byte offset off. prevHash/prevSeq describe the event before off
// ("" and 0 at offset 0); every event must have Seq == previous Seq + 1.
// Each line must be byte-identical to the canonical encoding of the parsed event, so bytes the
// struct would drop (extra, case-folded or repeated keys) cannot hide outside the hash.
// Memory is bounded by the longest line. A torn trailing line (no newline) is ignored.
func ReadFrom(ctx context.Context, path string, off int64, prevHash string, prevSeq uint64, fn func(e Event, next int64) error) error {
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
	pos, last := off, prevSeq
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
			if json.Unmarshal(b, &e) == nil && e.V > FormatVersion {
				return fmt.Errorf("%w: event at byte %d has format v%d, this efk understands up to v%d", ErrFormatNewer, start, e.V, FormatVersion)
			}
			if json.Unmarshal(b, &e) != nil || e.V != FormatVersion {
				return fmt.Errorf("%w: at byte %d", ErrCorrupt, start)
			}
			if e.Seq != last+1 {
				return fmt.Errorf("%w: seq %d after %d", ErrCorrupt, e.Seq, last)
			}
			if !VerifyLink(e, prevHash) {
				return fmt.Errorf("%w: seq %d", ErrChain, e.Seq)
			}
			if canon, err := json.Marshal(e); err != nil || !bytes.Equal(canon, b[:len(b)-1]) {
				return fmt.Errorf("%w: seq %d: non-canonical bytes", ErrChain, e.Seq)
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
