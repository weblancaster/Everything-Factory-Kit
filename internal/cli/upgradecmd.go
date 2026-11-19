package cli

import (
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
)

// Upgrade verdicts for one factory.
const (
	verdictOK      = "ok"      // this binary reads and writes the factory as is
	verdictMigrate = "migrate" // older format; the first write migrates it with a backup
	verdictRefuse  = "refuse"  // newer or unreadable; this binary must not touch it
)

type upgradeRow struct {
	ID      string   `json:"id"`
	Root    string   `json:"root"`
	Verdict string   `json:"verdict"`
	Format  int      `json:"format"`
	Reasons []string `json:"reasons,omitempty"`
}

// checkFactory is read-only: it never writes, locks or migrates.
func checkFactory(e registry.Entry) upgradeRow {
	r := upgradeRow{ID: e.ID, Root: e.Root, Verdict: verdictOK}
	if _, err := os.Stat(filepath.Join(e.Root, ".factory")); err != nil {
		r.Reasons = []string{"no .factory directory at the registered root; nothing to upgrade"}
		return r
	}
	v, err := eventlog.Format(filepath.Join(e.Root, ".factory", "events.jsonl"))
	r.Format = v
	switch {
	case err != nil:
		r.Verdict, r.Reasons = verdictRefuse, []string{err.Error()}
	case v > eventlog.FormatVersion:
		r.Verdict = verdictRefuse
		r.Reasons = []string{fmt.Sprintf("%s: event log format v%d, this efk understands up to v%d", efkerr.New("FORMAT_NEWER", "").Code, v, eventlog.FormatVersion)}
	case v > 0 && v < eventlog.FormatVersion:
		r.Verdict = verdictMigrate
		r.Reasons = []string{fmt.Sprintf("event log format v%d will be migrated to v%d with a backup in .factory/backups/", v, eventlog.FormatVersion)}
	}
	return r
}

func upgradeRows() ([]upgradeRow, error) {
	f, err := registry.Read()
	if err != nil {
		return nil, err
	}
	rows := make([]upgradeRow, 0, len(f.Factories))
	for _, e := range f.Factories {
		rows = append(rows, checkFactory(e))
	}
	return rows, nil
}

func refused(rows []upgradeRow) []string {
	var ids []string
	for _, r := range rows {
		if r.Verdict == verdictRefuse {
			ids = append(ids, r.ID)
		}
	}
	return ids
}

// Upgrade implements `efk upgrade check [--json]`: per registered factory, ok|migrate|refuse
// for this binary. Exits non-zero (UPGRADE_REFUSED) when any factory is refused.
func Upgrade(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk upgrade check [--json]")
	if len(args) == 0 || args[0] != "check" {
		return usage
	}
	fs := flag.NewFlagSet("upgrade check", flag.ContinueOnError)
	fs.SetOutput(errw)
	asJSON := fs.Bool("json", false, "print JSON")
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
		return usage
	}
	rows, err := upgradeRows()
	if err != nil {
		return err
	}
	bad := refused(rows)
	if *asJSON {
		if err := writeJSON(out, map[string]any{"ok": len(bad) == 0, "factories": rows}); err != nil {
			return err
		}
	} else {
		var b strings.Builder
		for _, r := range rows {
			fmt.Fprintf(&b, "%s  %s  %s  %s\n", r.ID, r.Verdict, r.Root, strings.Join(r.Reasons, "; "))
		}
		if len(rows) == 0 {
			b.WriteString("No registered factories.\n")
		}
		if _, err := io.WriteString(out, b.String()); err != nil {
			return err
		}
	}
	if len(bad) > 0 {
		return efkerr.New("UPGRADE_REFUSED", "this efk cannot safely take over: "+strings.Join(bad, ", "))
	}
	return nil
}

// preflight is run by install-self before it replaces the binary.
func preflight() error {
	rows, err := upgradeRows()
	if err != nil {
		return err
	}
	if bad := refused(rows); len(bad) > 0 {
		return efkerr.New("UPGRADE_REFUSED", "install-self aborted, nothing was installed; refused factories: "+strings.Join(bad, ", ")+" (run `efk upgrade check`)")
	}
	return nil
}
