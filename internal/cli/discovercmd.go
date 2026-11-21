package cli

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/discover"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// discoverEnv is the injected network source; tests replace it (restored in t.Cleanup).
var discoverSrc discover.Source = discover.HTTPSource{}

// Discover implements `efk discover [--json] [--dir D]`: recommend official skills, official MCP
// servers and catalogue items for the recorded intent, and log one kit_suggested per new
// recommendation. It installs nothing and writes only under the factory dir.
func Discover(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk discover [--json] [--dir D]")
	fs := flag.NewFlagSet("discover", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	asJSON := fs.Bool("json", false, "JSON output")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return usage
	}
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot run discover")
	}
	d := filepath.Clean(*dir)
	b, err := os.ReadFile(filepath.Join(d, "intent.yaml"))
	if errors.Is(err, os.ErrNotExist) {
		return efkerr.New("DISCOVER_NO_INTENT", "no "+filepath.Join(d, "intent.yaml"))
	} else if err != nil {
		return err
	}
	in, err := interview.ParseIntent(b)
	if err != nil {
		return err
	}
	root, err := filepath.Abs(filepath.Join(d, ".."))
	if err != nil {
		return err
	}
	ctx := context.Background()
	s := store.Open(d, store.Options{})
	defer func() { _ = s.Close(ctx) }()
	board, err := s.Board(ctx)
	if err != nil {
		return err
	}
	res := discover.Run(ctx, in, root, discover.Env{Src: discoverSrc, CacheDir: filepath.Join(d, "cache")}, installedKit(board))
	hint := interview.PlanningHintFor(in)
	res.Planning = &hint

	suggested := suggestedIDs(filepath.Join(d, "events.jsonl"))
	var fresh []discover.Rec
	for _, r := range res.Recommendations {
		if !suggested[r.ID] {
			fresh = append(fresh, r)
		}
	}
	if len(fresh) > 0 {
		err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
			for _, r := range fresh {
				if _, err := tx.Emit("kit_suggested", eventlog.KitData{ItemID: r.ID, Type: r.Type, Stage: r.Stage, Trust: r.Trust, Source: r.Source}); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	if *asJSON {
		return writeJSON(out, res)
	}
	_, _ = fmt.Fprintf(out, "terms: %s\n", strings.Join(res.Terms, ", "))
	for _, r := range res.Recommendations {
		_, _ = fmt.Fprintln(out, r.Summary())
		if r.Install != nil {
			_, _ = fmt.Fprintln(out, "    install: "+*r.Install)
		}
	}
	for _, k := range res.Skipped {
		_, _ = fmt.Fprintf(out, "skipped %s: %s\n", k.Source, k.Reason)
	}
	if len(hint.Gaps) == 0 {
		_, _ = fmt.Fprintln(out, "planning: efk-plan; intent complete")
	} else {
		_, _ = fmt.Fprintf(out, "planning: efk-plan; intent gaps: %s\n", strings.Join(hint.Gaps, ", "))
	}
	if res.AuditFailed+res.AuditUnresolved > 0 {
		_, _ = fmt.Fprintf(out, "skills dropped: %d failed the audit, %d could not be fetched\n", res.AuditFailed, res.AuditUnresolved)
	}
	return nil
}

// suggestedIDs returns the item ids already recorded by kit_suggested events.
func suggestedIDs(path string) map[string]bool {
	ids := map[string]bool{}
	f, err := os.Open(path)
	if err != nil {
		return ids
	}
	defer func() { _ = f.Close() }()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 16<<20)
	for sc.Scan() {
		var e struct {
			Event string `json:"event"`
			Data  struct {
				ItemID string `json:"item_id"`
			} `json:"data"`
		}
		if json.Unmarshal(sc.Bytes(), &e) == nil && e.Event == "kit_suggested" {
			ids[e.Data.ItemID] = true
		}
	}
	return ids
}
