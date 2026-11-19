package cli

import (
	"context"
	"flag"
	"fmt"
	"io"
	"path/filepath"

	"github.com/weblancaster/Everything-Factory-Kit/internal/diagnostics"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Diagnostics implements `efk diagnostics [--json]`: read-only health checks. It appends no
// event and writes nothing under the factory dir; the only subprocesses are `<harness> --version`
// and `gh auth status`, whose output is discarded.
func Diagnostics(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("diagnostics", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		asJSON := fs.Bool("json", false, "print the report as JSON")
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk diagnostics [--json] [--dir D] [--config F]")
		}
		o := diagnostics.Options{Dir: filepath.Clean(e.dir), ConfigPath: e.path, Kinds: e.opts().Kinds, Version: Version}
		r := diagnostics.Run(context.Background(), o)
		if *asJSON {
			if err := writeJSON(out, r); err != nil {
				return err
			}
		} else {
			for _, c := range r.Checks {
				_, _ = fmt.Fprintf(out, "%-4s  %-10s  %s\n", c.Status, c.ID, c.Detail)
				if c.Fix != "" {
					_, _ = fmt.Fprintf(out, "      fix: %s\n", c.Fix)
				}
			}
		}
		if r.Status == diagnostics.Fail {
			return efkerr.New("DIAGNOSTICS_FAILED", "one or more checks failed")
		}
		return nil
	}
}
