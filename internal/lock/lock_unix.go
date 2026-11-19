//go:build unix

package lock

import (
	"context"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

type Lock struct{ f *os.File }

func (l *Lock) Release() error {
	defer l.f.Close()
	return unix.Flock(int(l.f.Fd()), unix.LOCK_UN)
}

// Acquire blocks until held or ctx ends. The OS releases it if the process dies.
func Acquire(ctx context.Context, path string) (*Lock, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, err
	}
	backoff := 5 * time.Millisecond
	for {
		if unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB) == nil {
			return &Lock{f}, nil
		}
		t := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			t.Stop()
			_ = f.Close()
			return nil, ErrLocked
		case <-t.C:
		}
		if backoff < 250*time.Millisecond {
			backoff *= 2
		}
	}
}

// Held reports whether another process holds the lock at path. It never creates the file
// (a missing file means not held) and releases its probe immediately. Errors count as not held.
func Held(path string) bool {
	h, _ := Probe(path)
	return h
}

// Probe is Held that also reports when the state cannot be determined (e.g. unreadable file):
// a missing file is (false, nil); any other open error is returned so callers can say "unknown".
func Probe(path string) (bool, error) {
	f, err := os.Open(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer f.Close()
	if unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB) != nil {
		return true, nil
	}
	_ = unix.Flock(int(f.Fd()), unix.LOCK_UN)
	return false, nil
}
