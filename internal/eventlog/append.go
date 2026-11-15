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
	if err := f.Sync(); err != nil {
		return 0, err
	}
	st, err := f.Stat()
	if err != nil {
		return 0, err
	}
	return st.Size(), nil
}

// truncateTornTail drops a trailing partial line (left by a crash mid-write).
func truncateTornTail(f *os.File) error {
	st, err := f.Stat()
	if err != nil || st.Size() == 0 {
		return err
	}
	n := st.Size()
	if n > 1<<20 {
		n = 1 << 20
	}
	buf := make([]byte, n)
	if _, err := f.ReadAt(buf, st.Size()-n); err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if buf[len(buf)-1] == '\n' {
		return nil
	}
	return f.Truncate(st.Size() - n + int64(bytes.LastIndexByte(buf, '\n')+1))
}
