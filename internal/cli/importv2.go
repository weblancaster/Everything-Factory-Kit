package cli

import (
	"context"
	"flag"
	"fmt"
	"io"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/importv2"
)

// ImportV2 implements `efk import-v2 --from <v2 .factory> --to <new v3 dir> [--dry-run]`.
// The source is opened read-only; the target must be missing, empty, or this same import.
func ImportV2(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("import-v2", flag.ContinueOnError)
	fs.SetOutput(errw)
	from := fs.String("from", "", "v2 .factory dir (read-only)")
	to := fs.String("to", "", "v3 dir to create")
	dry := fs.Bool("dry-run", false, "map and replay in a scratch dir; write nothing")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 || *from == "" || *to == "" {
		return efkerr.New("USAGE", "efk import-v2 --from <v2 .factory dir> --to <new v3 dir> [--dry-run]")
	}
	rep, err := importv2.Run(context.Background(), importv2.Options{From: *from, To: *to, DryRun: *dry})
	if err != nil {
		return err
	}
	if len(rep.SkippedApprovals) > 0 {
		_, _ = fmt.Fprintf(errw, "skipped approvals (not migrated; re-approve in v3 if still wanted):\n")
		for _, a := range rep.SkippedApprovals {
			_, _ = fmt.Fprintf(errw, "  seq %d %s %s sha256:%s\n", a.Seq, a.Event, a.ID, a.SHA256)
		}
	}
	return writeJSON(out, rep)
}
