package cli

import (
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
)

// factoryRow is a registry entry plus live state; it is the `factories --json` row the desktop
// app parses (FactoryRow in desktop/src-tauri/src/lib.rs).
type factoryRow struct {
	registry.Entry
	Running bool `json:"running"`
	Missing bool `json:"missing"`
	Valid   bool `json:"valid"`
}

// Factories implements `efk factories [--json] | forget <id> | reassign-port <id>`: the per-user
// factory registry the desktop app reads. Listing is read-only: it never writes the registry,
// takes its lock or creates files in a factory.
func Factories(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("factories", flag.ContinueOnError)
	fs.SetOutput(errw)
	asJSON := fs.Bool("json", false, "print JSON")
	usage := efkerr.New("USAGE", "efk factories [--json] | efk factories forget <id> | efk factories reassign-port <id>")
	if err := fs.Parse(args); err != nil {
		return usage
	}
	rest := fs.Args()
	if len(rest) == 0 {
		f, err := registry.Read()
		if err != nil {
			return err
		}
		rows := make([]factoryRow, 0, len(f.Factories))
		for _, e := range f.Factories {
			rows = append(rows, rowFor(e))
		}
		if *asJSON {
			return writeJSON(out, map[string]any{"factories_path": registry.Path(), "factories": rows})
		}
		_, err = io.WriteString(out, formatRows(rows))
		return err
	}
	if len(rest) != 2 || (rest[0] != "forget" && rest[0] != "reassign-port") {
		return usage
	}
	id := rest[1]
	if rest[0] == "reassign-port" {
		e, err := registry.ReassignPort(id)
		if err != nil {
			return err
		}
		return writeJSON(out, map[string]any{"ok": true, "id": e.ID, "watch_port": e.WatchPort})
	}
	e, err := registry.Find(id)
	if err != nil {
		return err
	}
	if sp, err := serviceFor(filepath.Join(e.Root, ".factory"), e.Root); err == nil {
		if _, err := os.Stat(sp.File); err == nil {
			return efkerr.New("DAEMON_INSTALLED", "factory "+id+" still has an installed daemon service ("+sp.File+")")
		}
	}
	if _, err := registry.Forget(id); err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"ok": true})
}

func rowFor(e registry.Entry) factoryRow {
	r := factoryRow{Entry: e}
	st, err := os.Stat(e.Root)
	r.Missing = err != nil
	if r.Missing {
		return r
	}
	_, ferr := os.Stat(filepath.Join(e.Root, ".factory"))
	r.Valid = st.IsDir() && ownedByMe(st) && ferr == nil
	r.Running = lock.Held(filepath.Join(e.Root, ".factory", "locks", "daemon.lock"))
	return r
}

func formatRows(rows []factoryRow) string {
	if len(rows) == 0 {
		return "No registered factories.\n"
	}
	var b strings.Builder
	for _, r := range rows {
		state := []string{"stopped"}
		if r.Running {
			state[0] = "running"
		}
		if r.Missing {
			state = append(state, "missing")
		}
		if r.Valid {
			state = append(state, "valid")
		} else {
			state = append(state, "invalid")
		}
		fmt.Fprintf(&b, "%s  %s  %s  port:%d  %s\n", r.ID, filepath.Base(r.Root), r.Root, r.WatchPort, strings.Join(state, ", "))
	}
	return b.String()
}
