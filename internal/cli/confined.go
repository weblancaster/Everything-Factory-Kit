package cli

import (
	"bytes"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

var errNotConfined = errors.New("path not confined")

// readConfined reads base/rel only when every element of rel is one plain name, neither the file
// nor any dir on the way is a symlink (the resolved path must equal resolved(base)/rel), the file
// is regular and at most max bytes, and the opened file is the one that was checked. Workers
// control the dirs this reads from, so nothing here ever follows a link out of base.
func readConfined(base, rel string, max int64) ([]byte, error) {
	return readConfinedN(base, rel, max, false)
}

// readConfinedN is readConfined; with head set, a larger file is not refused but only its first
// max bytes are returned.
func readConfinedN(base, rel string, max int64, head bool) ([]byte, error) {
	limit := max
	if head {
		limit = math.MaxInt64
	}
	f, _, err := openConfined(base, rel, limit)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > max {
		if !head {
			return nil, errNotConfined
		}
		b = b[:max]
	}
	return b, nil
}

// tailConfined reads the last max bytes of base/rel under readConfined's rules; cut reports that
// the file is larger, so the bytes do not start at its first byte. max <= 0 is refused.
func tailConfined(base, rel string, max int64) (b []byte, cut bool, err error) {
	if max <= 0 {
		return nil, false, errNotConfined
	}
	f, fi, err := openConfined(base, rel, math.MaxInt64)
	if err != nil {
		return nil, false, err
	}
	defer f.Close()
	off := int64(0)
	if fi.Size() > max {
		off, cut = fi.Size()-max, true
	}
	b = make([]byte, fi.Size()-off)
	n, err := f.ReadAt(b, off)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, false, err
	}
	return b[:n], cut, nil
}

// openConfined opens base/rel for reading after readConfined's checks: plain names only, no
// symlink anywhere on the way below base, a regular file of at most limit bytes (as the Lstat
// before the open sees it: a larger file is refused with errNotConfined without being opened,
// readable or not), and the opened file is the one that was checked. The FileInfo is the opened
// descriptor's own Stat.
func openConfined(base, rel string, limit int64) (*os.File, os.FileInfo, error) {
	parts := strings.Split(rel, "/")
	for _, p := range parts {
		if p == "" || p == "." || p == ".." || p != filepath.Base(p) {
			return nil, nil, errNotConfined
		}
	}
	root, err := filepath.EvalSymlinks(base)
	if err != nil {
		return nil, nil, err
	}
	src := filepath.Join(append([]string{base}, parts...)...)
	real, err := filepath.EvalSymlinks(src)
	if err != nil {
		return nil, nil, err
	}
	if real != filepath.Join(append([]string{root}, parts...)...) {
		return nil, nil, errNotConfined
	}
	fi, err := os.Lstat(src)
	if err != nil {
		return nil, nil, err
	}
	if !fi.Mode().IsRegular() || fi.Size() > limit {
		return nil, nil, errNotConfined
	}
	// O_NONBLOCK: a file swapped for a FIFO after the Lstat must not hang the open (SameFile then refuses it).
	f, err := os.OpenFile(src, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	ofi, err := f.Stat()
	if err != nil || !os.SameFile(fi, ofi) {
		_ = f.Close()
		return nil, nil, errNotConfined
	}
	return f, ofi, nil
}

// maxLogLine caps the worker.log line shown for a stuck review.
const maxLogLine = 200

// firstLogLine is the first non-blank line of runs/<run>/worker.log (read confined, first 64 KiB
// only, capped at maxLogLine bytes); "" when there is none or it cannot be read safely.
func firstLogLine(factoryDir, runID string) string {
	if runID == "" || runID != filepath.Base(runID) || runID == "." || runID == ".." {
		return ""
	}
	b, err := readConfinedN(filepath.Join(factoryDir, "runs", runID), "worker.log", 64<<10, true)
	if err != nil {
		return ""
	}
	for _, raw := range bytes.Split(b, []byte("\n")) {
		l := strings.TrimSpace(string(raw))
		if l == "" {
			continue
		}
		if len(l) > maxLogLine {
			l = strings.ToValidUTF8(l[:maxLogLine], "") + "…"
		}
		return l
	}
	return ""
}
