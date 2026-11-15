//go:build windows

package approve

import (
	"os"

	"golang.org/x/sys/windows"
)

// stdinTTY reports whether stdin is a console.
func stdinTTY() bool {
	var mode uint32
	return windows.GetConsoleMode(windows.Handle(os.Stdin.Fd()), &mode) == nil
}
