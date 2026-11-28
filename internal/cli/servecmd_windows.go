//go:build windows

package cli

import (
	"io"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Serve is unsupported on Windows hosts.
func Serve(args []string, out, errw io.Writer) error {
	return efkerr.New("SERVE_UNSUPPORTED", "efk serve runs on Linux and macOS hosts")
}
