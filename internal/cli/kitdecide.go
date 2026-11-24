package cli

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/discover"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// The human decides every `efk discover` recommendation: accept (its install command, an
// `efk kit add`) or decline (`efk kit decline <id>`). A decision is read from the board
// (installed = accepted) and the log (kit_declined, or kit_removed: taking an item out is a no).
const (
	decisionUndecided = "undecided"
	decisionAccepted  = "accepted"
	decisionDeclined  = "declined"
)

// kitLog is what the event log says about recommended kit items.
type kitLog struct {
	suggested map[string]eventlog.KitData // id -> its kit_suggested payload
	declined  map[string]bool             // kit_declined or kit_removed seen
}

// readKitLog scans events.jsonl for kit_suggested, kit_declined and kit_removed. A missing log
// is an empty one.
func readKitLog(path string) kitLog {
	k := kitLog{suggested: map[string]eventlog.KitData{}, declined: map[string]bool{}}
	f, err := os.Open(path)
	if err != nil {
		return k
	}
	defer func() { _ = f.Close() }()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 16<<20)
	for sc.Scan() {
		var e struct {
			Event string           `json:"event"`
			Data  eventlog.KitData `json:"data"`
		}
		if json.Unmarshal(sc.Bytes(), &e) != nil || e.Data.ItemID == "" {
			continue
		}
		switch e.Event {
		case "kit_suggested":
			k.suggested[e.Data.ItemID] = e.Data
		case "kit_declined", "kit_removed":
			k.declined[e.Data.ItemID] = true
		}
	}
	return k
}

// decision is the human's answer to recommendation id so far.
func (k kitLog) decision(id string, b board.Board) string {
	if _, in := b.Kit[id]; in {
		return decisionAccepted
	}
	if k.declined[id] {
		return decisionDeclined
	}
	return decisionUndecided
}

// askHuman is the operator's instruction while recommendations wait for the human.
const askHuman = "ask the human about each undecided recommendation, one at a time: show its ask, " +
	"run its install on an explicit yes and its decline on a no; never decide for them"

// discoverNext says what comes after `efk discover` in factory dir d: ask the human while any
// recommendation is undecided, then compile the intent (unless the factory is already set up).
func discoverNext(d string, undecided int) string {
	initCmd := "efk init --from-intent " + filepath.Join(d, "intent.yaml")
	if filepath.Clean(d) != ".factory" {
		initCmd = fmt.Sprintf("efk init --dir %s --from-intent %s", d, filepath.Join(d, "intent.yaml"))
	}
	if _, err := os.Stat(filepath.Join(d, "efk.yaml")); err == nil {
		initCmd = ""
	}
	switch {
	case undecided > 0 && initCmd != "":
		return askHuman + "; then: " + initCmd
	case undecided > 0:
		return askHuman
	}
	return initCmd
}

// kitDecline implements `efk kit decline <id>`: record the human's no to an `efk discover`
// recommendation (kit_declined). Idempotent; an installed item is taken out with kit remove.
func (e *cfgEnv) kitDecline(id string, out io.Writer) error {
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot decide on recommendations")
	}
	kl := readKitLog(filepath.Join(e.dir, "events.jsonl"))
	sug, ok := kl.suggested[id]
	if !ok {
		return efkerr.New("KIT_NOT_SUGGESTED", fmt.Sprintf("%q is not an efk discover recommendation", id))
	}
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	already := false
	err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		if _, in := tx.Board.Kit[id]; in {
			return efkerr.New("KIT_INSTALLED", id+" is installed (accepted); take it out with `efk kit remove "+id+"`")
		}
		if kl.declined[id] {
			already = true
			return nil
		}
		_, err := tx.Emit("kit_declined", eventlog.KitData{ItemID: id, Type: sug.Type, Stage: sug.Stage, Trust: sug.Trust, Source: sug.Source})
		return err
	})
	if err != nil {
		return err
	}
	res := map[string]any{"id": id, "declined": true}
	if already {
		res["already"] = true
	}
	return writeJSON(out, res)
}

// discovered is <dir>/discover.json: every recommendation `efk discover` listed for one intent,
// merged across runs (an item a flaky source drops later still waits for its decision).
type discovered struct {
	IntentSHA256    string         `json:"intent_sha256"`
	Recommendations []discover.Rec `json:"recommendations"`
}

func discoveredPath(d string) string { return filepath.Join(d, "discover.json") }

// loadDiscovered reads <d>/discover.json; ok=false when it is missing or unreadable.
func loadDiscovered(d string) (discovered, bool) {
	var x discovered
	b, err := os.ReadFile(discoveredPath(d))
	if err != nil || json.Unmarshal(b, &x) != nil {
		return discovered{}, false
	}
	return x, true
}

// mergeDiscovered appends the recommendations an earlier run listed for the same intent that this
// run did not (an accepted catalogue item is no longer suggested; a source may be offline).
func mergeDiscovered(d, intentSHA string, recs []discover.Rec) []discover.Rec {
	prev, ok := loadDiscovered(d)
	if !ok || prev.IntentSHA256 != intentSHA {
		return recs
	}
	seen := map[string]bool{}
	for _, r := range recs {
		seen[r.ID] = true
	}
	for _, r := range prev.Recommendations {
		if !seen[r.ID] {
			seen[r.ID] = true
			recs = append(recs, r)
		}
	}
	return recs
}

// saveDiscovered writes <d>/discover.json atomically; decisions are not stored (the log has them).
func saveDiscovered(d, intentSHA string, recs []discover.Rec) error {
	x := discovered{IntentSHA256: intentSHA, Recommendations: make([]discover.Rec, len(recs))}
	for i, r := range recs {
		r.Decision = ""
		x.Recommendations[i] = r
	}
	b, err := json.MarshalIndent(x, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(d, 0o755); err != nil {
		return err
	}
	tmp := discoveredPath(d) + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, discoveredPath(d))
}

// kitGate is `efk init --from-intent`'s check that the human saw the tools and skills recommended
// for this intent: efk discover ran on these exact intent bytes, and each of its recommendations
// is accepted (installed) or declined.
func kitGate(d string, intent []byte) error {
	x, ok := loadDiscovered(d)
	switch {
	case !ok:
		return efkerr.New("DISCOVER_REQUIRED", "efk discover has not run for this intent ("+discoveredPath(d)+" missing)")
	case x.IntentSHA256 != sha256Hex(intent):
		return efkerr.New("DISCOVER_REQUIRED", "the intent changed since efk discover ran; its recommendations may differ")
	}
	ctx := context.Background()
	s := store.Open(d, store.Options{})
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	kl := readKitLog(filepath.Join(d, "events.jsonl"))
	var waiting []string
	for _, r := range x.Recommendations {
		if kl.decision(r.ID, b) == decisionUndecided {
			waiting = append(waiting, r.ID)
		}
	}
	if len(waiting) > 0 {
		return efkerr.New("KIT_UNDECIDED", fmt.Sprintf("%d recommendation(s) from efk discover wait for the human's accept or decline: %s",
			len(waiting), strings.Join(waiting, ", ")))
	}
	return nil
}
