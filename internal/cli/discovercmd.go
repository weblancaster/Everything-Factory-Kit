package cli

import (
	"context"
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
// servers and catalogue items for the recorded intent and log one kit_suggested per new
// recommendation. Each one shows the human's decision so far (undecided | accepted | declined),
// the question to put to them and the commands for a yes and a no; `next` tells the operator to
// ask while any is undecided. The list for this intent is kept in <dir>/discover.json, which
// `efk init --from-intent` checks. It installs nothing and writes only under the factory dir.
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
	bd, err := s.Board(ctx)
	if err != nil {
		return err
	}
	res := discover.Run(ctx, in, root, discover.Env{Src: discoverSrc, CacheDir: filepath.Join(d, "cache"), LsRemote: discoverLsRemote, Archive: discoverArchive}, installedKit(bd))
	hint := interview.PlanningHintFor(in)
	res.Planning = &hint

	intentSHA := sha256Hex(b)
	res.Recommendations = mergeDiscovered(d, intentSHA, res.Recommendations)
	kl := readKitLog(filepath.Join(d, "events.jsonl"))
	var fresh []discover.Rec
	for _, r := range res.Recommendations {
		if _, ok := kl.suggested[r.ID]; !ok {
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
	res.Undecided = []string{}
	for i := range res.Recommendations {
		r := &res.Recommendations[i]
		r.Decision = kl.decision(r.ID, bd)
		if r.Decision == decisionUndecided {
			res.Undecided = append(res.Undecided, r.ID)
		}
	}
	res.Next = discoverNext(d, len(res.Undecided))
	if err := saveDiscovered(d, intentSHA, res.Recommendations); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(out, res)
	}
	_, _ = fmt.Fprintf(out, "terms: %s\n", strings.Join(res.Terms, ", "))
	for _, r := range res.Recommendations {
		_, _ = fmt.Fprintf(out, "%s [%s]\n", r.Summary(), r.Decision)
		if r.Decision != decisionUndecided {
			continue
		}
		_, _ = fmt.Fprintln(out, "    ask: "+r.Ask)
		if r.Install != nil {
			_, _ = fmt.Fprintln(out, "    install: "+*r.Install)
		}
		_, _ = fmt.Fprintln(out, "    decline: "+r.Decline)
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
	if len(res.Undecided) > 0 {
		_, _ = fmt.Fprintf(out, "undecided: %s\n", strings.Join(res.Undecided, ", "))
	}
	if res.Next != "" {
		_, _ = fmt.Fprintf(out, "next: %s\n", res.Next)
	}
	return nil
}
