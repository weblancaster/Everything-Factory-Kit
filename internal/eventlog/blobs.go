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

// Put stores body and returns its sha256 hex. Idempotent.
func (b Blobs) Put(body []byte) (string, error) {
	sum := sha256.Sum256(body)
	h := hex.EncodeToString(sum[:])
	p := filepath.Join(b.Dir, h)
	if _, err := os.Stat(p); err == nil {
		return h, nil
	}
	if err := os.MkdirAll(b.Dir, 0o755); err != nil {
		return "", err
	}
	tmp := p + ".tmp"
	_ = os.Remove(tmp)
	if err := os.WriteFile(tmp, body, 0o444); err != nil {
		return "", err
	}
	return h, os.Rename(tmp, p)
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
