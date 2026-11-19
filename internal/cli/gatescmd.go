package cli

import (
	"flag"
	"fmt"
	"io"
	"path/filepath"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/gate"
)

// Gates implements `efk gates cache clear`: empty .factory/cache/gates.
func Gates(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("gates", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	usage := efkerr.New("USAGE", "efk gates cache clear [--dir D]")
	if len(args) < 2 || args[0] != "cache" || args[1] != "clear" {
		return usage
	}
	if err := fs.Parse(args[2:]); err != nil || fs.NArg() > 0 {
		return usage
	}
	n, err := gate.ClearCache(gateCacheDir(filepath.Clean(*dir)))
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintf(out, "{\"cleared\":%d}\n", n)
	return nil
}
