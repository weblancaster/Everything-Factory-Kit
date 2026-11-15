package eventlog

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// Blobs is a content-addressed store, typically .factory/blobs/sha256.
type Blobs struct{ Dir string }

var ErrTampered = errors.New("content does not match hash")

// Put stores body and returns its sha256 hex. Idempotent and safe for concurrent writers of
// the same body: each writer uses its own temp file, fsyncs it, then renames it into place.
// An existing file whose content does not match its hash (e.g. empty after a crash) is replaced.
func (b Blobs) Put(body []byte) (string, error) {
	sum := sha256.Sum256(body)
	h := hex.EncodeToString(sum[:])
	p := filepath.Join(b.Dir, h)
	if _, err := b.Get(h); err == nil {
		return h, nil
	}
	if err := os.MkdirAll(b.Dir, 0o755); err != nil {
		return "", err
	}
	f, err := os.CreateTemp(b.Dir, h+".*.tmp")
	if err != nil {
		return "", err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	_, werr := f.Write(body)
	if werr == nil {
		werr = f.Sync()
	}
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr == nil {
		werr = os.Chmod(tmp, 0o444)
	}
	if werr != nil {
		return "", werr
	}
	if err := os.Rename(tmp, p); err != nil {
		if _, gerr := b.Get(h); gerr == nil {
			return h, nil
		}
		return "", err
	}
	return h, nil
}

// Get returns the body for h, verifying its hash.
func (b Blobs) Get(h string) ([]byte, error) {
	body, err := os.ReadFile(filepath.Join(b.Dir, h))
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(body)
	if hex.EncodeToString(sum[:]) != h {
		return nil, fmt.Errorf("blob %s: %w", h, ErrTampered)
	}
	return body, nil
}
