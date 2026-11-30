//go:build unix

package hydrate

import (
	"net"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// An irregular entry fails the whole hydration closed, and is never opened: opening a FIFO with no
// writer would block this test forever.
func TestIrregularEntriesFailClosed(t *testing.T) {
	for name, mk := range map[string]func(p string) (func(), error){
		"fifo": func(p string) (func(), error) { return func() {}, unix.Mkfifo(p, 0o600) },
		"socket": func(p string) (func(), error) {
			l, err := net.Listen("unix", p)
			return func() { _ = l.Close() }, err
		},
		"char device": func(p string) (func(), error) { return func() {}, unix.Mknod(p, unix.S_IFCHR|0o600, 0) },
	} {
		t.Run(name, func(t *testing.T) {
			o, src, dst := opts(t, "d")
			write(t, filepath.Join(src, "d/a"), "a")
			// short path: unix socket paths are limited to ~100 bytes
			p := filepath.Join(src, "d", "z")
			cleanup, err := mk(p)
			if err != nil {
				t.Skipf("cannot create %s here: %v", name, err)
			}
			defer cleanup()
			done := make(chan error, 1)
			go func() { _, err := Hydrate(o); done <- err }()
			select {
			case err := <-done:
				wantCode(t, err, CodeFailed)
			case <-time.After(10 * time.Second):
				t.Fatal("Hydrate blocked: it opened the irregular entry")
			}
			empty(t, dst)
		})
	}
	// An irregular root fails too.
	o, src, _ := opts(t, "pipe")
	if err := unix.Mkfifo(filepath.Join(src, "pipe"), 0o600); err != nil {
		t.Skip(err)
	}
	done := make(chan error, 1)
	go func() { _, err := Hydrate(o); done <- err }()
	select {
	case err := <-done:
		wantCode(t, err, CodeFailed)
	case <-time.After(10 * time.Second):
		t.Fatal("blocked on a FIFO root")
	}
}
