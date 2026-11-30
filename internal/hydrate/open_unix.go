//go:build unix

package hydrate

import (
	"os"
	"syscall"
)

// openRead opens a file that Lstat said is regular, refusing a link swapped in since and never
// blocking on a FIFO swapped in since.
func openRead(p string) (*os.File, error) {
	return os.OpenFile(p, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}
