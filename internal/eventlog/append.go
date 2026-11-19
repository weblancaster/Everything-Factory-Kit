package eventlog

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
)

// Append seals e after prevHash and appends one fsynced line. Caller holds the store lock.
// It returns the new file size (the offset after e).
func Append(ctx context.Context, path string, e *Event, prevHash string) (int64, error) {
	return appendLine(ctx, path, e, prevHash, true)
}

// AppendNoSync is Append without the fsync. Benchmarks only: the store reaches it
// solely through an unexported option that only its tests can set.
func AppendNoSync(ctx context.Context, path string, e *Event, prevHash string) (int64, error) {
	return appendLine(ctx, path, e, prevHash, false)
}

// FaultHook, when non-nil, is called with "before-write" and "after-write" around each append
// and may return an error to simulate a failed append. Tests only; nil in production.
var FaultHook func(stage string) error

func fault(stage string) error {
	if FaultHook != nil {
		return FaultHook(stage)
	}
	return nil
}

func appendLine(ctx context.Context, path string, e *Event, prevHash string, sync bool) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if err := Seal(e, prevHash); err != nil {
		return 0, err
	}
	b, err := json.Marshal(e)
	if err != nil {
		return 0, err
	}
	if err := CheckFormat(path); err != nil {
		return 0, err
	}
	if err := fault("before-write"); err != nil {
		return 0, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	if err := truncateTornTail(f); err != nil {
		return 0, err
	}
	if _, err := f.Seek(0, io.SeekEnd); err != nil {
		return 0, err
	}
	if _, err := f.Write(append(b, '\n')); err != nil {
		return 0, err
	}
	if err := fault("after-write"); err != nil {
		return 0, err
	}
	if sync {
		if err := f.Sync(); err != nil {
			return 0, err
		}
	}
	st, err := f.Stat()
	if err != nil {
		return 0, err
	}
	return st.Size(), nil
}

// truncateTornTail drops a trailing partial line (left by a crash mid-write), scanning
// backwards in 1 MiB windows until it finds the last newline (or the start of the file).
func truncateTornTail(f *os.File) error {
	st, err := f.Stat()
	if err != nil || st.Size() == 0 {
		return err
	}
	const win = 1 << 20
	end := st.Size()
	buf := make([]byte, min(end, win))
	if _, err := f.ReadAt(buf[:1], end-1); err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if buf[0] == '\n' {
		return nil
	}
	for end > 0 {
		n := min(end, win)
		if _, err := f.ReadAt(buf[:n], end-n); err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if i := bytes.LastIndexByte(buf[:n], '\n'); i >= 0 {
			return f.Truncate(end - n + int64(i) + 1)
		}
		end -= n
	}
	return f.Truncate(0)
}
