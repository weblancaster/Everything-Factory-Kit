//go:build !windows

package approve

import (
	"os"

	"golang.org/x/sys/unix"
)

// stdinTTY reports whether stdin is a real terminal (termios succeeds). /dev/null and pipes are not.
func stdinTTY() bool {
	_, err := unix.IoctlGetTermios(int(os.Stdin.Fd()), ioctlGetTermios)
	return err == nil
}
