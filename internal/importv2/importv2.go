// Package importv2 converts a v2 (TypeScript EFK) .factory into a v3 log: full task/plan history,
// a fresh hash chain rooted at an imported_v2 event that records the v2 head line's sha256.
// The source is only ever read. The target is built in a sibling temp dir and renamed into place.
package importv2

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// Options: From is the v2 .factory dir (read-only); To the v3 dir to create.
type Options struct {
	From, To string
	DryRun   bool
}

// Report summarises an import (or a dry run).
type Report struct {
	Source       string         `json:"source"`
	V2Lines      int            `json:"v2_lines"`
	V2HeadSHA256 string         `json:"v2_head_sha256"`
	Events       int            `json:"v3_events"`
	Mapped       map[string]int `json:"mapped"`
	Skipped      map[string]int `json:"skipped"`
	Statuses     map[string]int `json:"task_statuses"`
	// SkippedApprovals lists v2 approvals that are deliberately NOT migrated (role, workflow,
	// lesson, skill_referenced, config_applied): re-approve them in v3 if still wanted.
	SkippedApprovals []SkippedApproval `json:"skipped_approvals"`
	AlreadyImported  bool              `json:"already_imported,omitempty"`
	DryRun           bool              `json:"dry_run,omitempty"`
}

// SkippedApproval names one unmigrated v2 approval: its event, subject id and the sha256 of
// its v2 line (so it can be found in the read-only source log).
type SkippedApproval struct {
	Seq    int64  `json:"seq"`
	Event  string `json:"event"`
	ID     string `json:"id"`
	SHA256 string `json:"sha256"`
}

// approvalPrefixes are the v2 event families whose approvals are not migrated.
var approvalPrefixes = []string{"role_", "workflow_", "lesson_", "skill_referenced", "config_applied"}

func skippedApproval(raw []byte, e v2) (SkippedApproval, bool) {
	hit := false
	for _, p := range approvalPrefixes {
		hit = hit || strings.HasPrefix(e.Event, p)
	}
	if !hit {
		return SkippedApproval{}, false
	}
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	id := ""
	for _, k := range []string{"role", "workflow_id", "workflow", "lesson_id", "skill_id", "skill", "config_sha256", "id"} {
		if v, ok := m[k].(string); ok && v != "" {
			id = v
			break
		}
	}
	sum := sha256.Sum256(raw)
	return SkippedApproval{Seq: e.Seq, Event: e.Event, ID: id, SHA256: hex.EncodeToString(sum[:])}, true
}

// Anchor is the payload of the first v3 event.
type Anchor struct {
	V2HeadSHA256 string `json:"v2_head_sha256"`
	V2Lines      int    `json:"v2_lines"`
	Source       string `json:"source"`
	// V3Events is how many v3 events (anchor included) the import wrote; the reducer allows
	// the v2 legacy moves only for import-actor events with seq <= it.
	V3Events uint64 `json:"v3_events"`
}

// v2 is the subset of a v2/v1 envelope the mapping reads (v1 lines lack v/actor/op_id: upcast).
type v2 struct {
	TS          time.Time `json:"ts"`
	Seq         int64     `json:"seq"`
	Event       string    `json:"event"`
	PlanID      string    `json:"plan_id"`
	TaskID      string    `json:"task_id"`
	RunID       string    `json:"run_id"`
	LineageID   string    `json:"lineage_id"`
	Role        string    `json:"role"`
	Stage       string    `json:"stage"`
	Tier        string    `json:"tier"`
	Status      string    `json:"status"`
	Attempt     *int      `json:"attempt"`
	ErrorCode   string    `json:"error_code"`
	Harness     string    `json:"harness"`
	Model       string    `json:"model"`
	Contract    string    `json:"contract_sha256"`
	Artifacts   string    `json:"artifacts_sha256"`
	PlanBody    string    `json:"plan_body"`
	PlanSHA256  string    `json:"plan_sha256"`
	ApprovedVia string    `json:"approved_via"`
	QuoteSHA256 string    `json:"quote_sha256"`
	Autonomous  bool      `json:"autonomous"`
	Verdict     string    `json:"review_verdict"`
	Reviewed    string    `json:"reviewed_sha256"`
}

var tsStatuses = map[string]bool{"queued": true, "claimed": true, "submitted": true, "verified_pass": true,
	"verified_fail": true, "released": true, "blocked_human": true, "blocked_founder": true, "blocked": true, "cancelled": true}

// Actor of every imported event; board.ImportActorID unlocks the v2-only moves.
var Actor = eventlog.Actor{Kind: "system", ID: board.ImportActorID, Session: "import-v2"}

// Run imports (or, with DryRun, only maps and replays in a scratch dir).
func Run(ctx context.Context, o Options) (Report, error) {
	src, err := filepath.Abs(o.From)
	if err != nil {
		return Report{}, err
	}
	rep := Report{Source: src, Mapped: map[string]int{}, Skipped: map[string]int{}, Statuses: map[string]int{}, DryRun: o.DryRun, SkippedApprovals: []SkippedApproval{}}
	lines, head, err := readSource(filepath.Join(src, "events.jsonl"), &rep)
	if err != nil {
		return rep, err
	}
	rep.V2Lines, rep.V2HeadSHA256 = len(lines), head
	if !o.DryRun {
		if done, err := checkTarget(o.To, head); err != nil || done {
			rep.AlreadyImported = done
			return rep, err
		}
	}
	parent := filepath.Dir(filepath.Clean(o.To))
	if o.DryRun {
		parent = ""
	} else if err := os.MkdirAll(parent, 0o755); err != nil {
		return rep, err
	}
	if !o.DryRun {
		removeStale(parent)
	}
	tmp, err := os.MkdirTemp(parent, ".import-v2-")
	if err != nil {
		return rep, err
	}
	defer func() { _ = os.RemoveAll(tmp) }()
	b, err := build(ctx, tmp, src, lines, &rep)
	if err != nil {
		return rep, err
	}
	for _, t := range b.Tasks {
		rep.Statuses[t.Status]++
	}
	if o.DryRun {
		return rep, nil
	}
	for _, f := range []string{"efk.yaml", "board.json"} {
		if body, err := os.ReadFile(filepath.Join(src, f)); err == nil {
			_ = os.MkdirAll(filepath.Join(tmp, "imported"), 0o755)
			if err := os.WriteFile(filepath.Join(tmp, "imported", "v2-"+f), body, 0o644); err != nil {
				return rep, err
			}
		}
	}
	if err := os.Remove(o.To); err != nil && !errors.Is(err, os.ErrNotExist) {
		return rep, efkerr.New("IMPORT_TARGET_NOT_EMPTY", o.To+": "+err.Error())
	}
	return rep, os.Rename(tmp, o.To)
}

// removeStale deletes .import-v2-* temp dirs a killed import left next to the target (older
// than an hour, so a concurrent import's live temp dir is never touched).
func removeStale(parent string) {
	ents, _ := os.ReadDir(parent)
	for _, d := range ents {
		if !d.IsDir() || !strings.HasPrefix(d.Name(), ".import-v2-") {
			continue
		}
		if fi, err := d.Info(); err == nil && time.Since(fi.ModTime()) > time.Hour {
			_ = os.RemoveAll(filepath.Join(parent, d.Name()))
		}
	}
}

func readSource(path string, rep *Report) ([]v2, string, error) {
	f, err := os.Open(path) // O_RDONLY
	if err != nil {
		return nil, "", efkerr.New("IMPORT_SOURCE_INVALID", err.Error())
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 1<<20)
	var out []v2
	var last []byte
	for n := 1; ; n++ {
		line, rerr := r.ReadBytes('\n')
		if t := bytes.TrimSpace(line); len(t) > 0 {
			var e v2
			if err := json.Unmarshal(t, &e); err != nil || e.Event == "" {
				return nil, "", efkerr.New("IMPORT_SOURCE_INVALID", fmt.Sprintf("%s:%d: not a v2 event", path, n))
			}
			if len(out) > 0 && e.Seq <= out[len(out)-1].Seq {
				return nil, "", efkerr.New("IMPORT_SOURCE_INVALID", fmt.Sprintf("%s:%d: seq not strictly increasing", path, n))
			}
			out, last = append(out, e), t
			if sa, ok := skippedApproval(t, e); ok {
				rep.SkippedApprovals = append(rep.SkippedApprovals, sa)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return nil, "", rerr
		}
	}
	if len(out) == 0 {
		return nil, "", efkerr.New("IMPORT_SOURCE_INVALID", path+": empty")
	}
	sum := sha256.Sum256(last)
	return out, hex.EncodeToString(sum[:]), nil
}

// checkTarget: missing/empty → import; first event imported_v2 with this head → done; else refuse.
func checkTarget(dir, head string) (bool, error) {
	ents, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) || (err == nil && len(ents) == 0) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	f, err := os.Open(filepath.Join(dir, "events.jsonl"))
	if err == nil {
		defer f.Close()
		line, _ := bufio.NewReader(f).ReadBytes('\n')
		var e eventlog.Event
		var a Anchor
		if json.Unmarshal(line, &e) == nil && e.Type == "imported_v2" && json.Unmarshal(e.Data, &a) == nil && a.V2HeadSHA256 == head {
			return true, nil
		}
	}
	return false, efkerr.New("IMPORT_TARGET_NOT_EMPTY", dir+" already holds a different factory")
}

type writer struct {
	b    board.Board
	buf  bytes.Buffer
	prev string
	seq  uint64
	rep  *Report
}

func (w *writer) emit(ts time.Time, typ string, data any) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	w.seq++
	e := eventlog.Event{V: 3, Seq: w.seq, TS: ts.UTC(), Type: typ, StateVersion: w.b.StateVersion, Actor: Actor, Data: raw}
	if !eventlog.NonMutating[typ] {
		e.StateVersion = e.Seq
	}
	if err := eventlog.Seal(&e, w.prev); err != nil {
		return err
	}
	if err := board.Apply(&w.b, e); err != nil {
		return efkerr.New("IMPORT_MAPPING_FAILED", err.Error())
	}
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	w.buf.Write(append(line, '\n'))
	w.prev = e.Hash
	w.rep.Mapped[typ]++
	w.rep.Events++
	return nil
}

// build maps twice: first to count the events (anchor's v3_events must cover them all), then
// for real with that count sealed into the anchor.
func build(ctx context.Context, dir, src string, lines []v2, rep *Report) (board.Board, error) {
	probe := *rep
	probe.Mapped, probe.Skipped = map[string]int{}, map[string]int{}
	w, err := mapAll(ctx, dir, src, lines, &probe, math.MaxInt64)
	if err != nil {
		return w.b, err
	}
	if w, err = mapAll(ctx, dir, src, lines, rep, w.seq); err != nil {
		return w.b, err
	}
	return w.b, writeLog(dir, w)
}

func mapAll(ctx context.Context, dir, src string, lines []v2, rep *Report, total uint64) (*writer, error) {
	w := &writer{b: board.New(), rep: rep}
	blobs := eventlog.Blobs{Dir: filepath.Join(dir, "blobs", "sha256")}
	if err := w.emit(lines[0].TS, "imported_v2", Anchor{V2HeadSHA256: rep.V2HeadSHA256, V2Lines: rep.V2Lines, Source: src, V3Events: total}); err != nil {
		return w, err
	}
	ts := map[string]string{} // task_id → TS-reducer status
	for _, e := range lines {
		if err := ctx.Err(); err != nil {
			return w, err
		}
		if err := mapOne(w, blobs, ts, e); err != nil {
			return w, fmt.Errorf("v2 seq %d %s: %w", e.Seq, e.Event, err)
		}
	}
	return w, nil
}

func writeLog(dir string, w *writer) error {
	path := filepath.Join(dir, "events.jsonl")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(w.buf.Bytes()); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

func ref(e v2) eventlog.TaskRef {
	r := eventlog.TaskRef{PlanID: e.PlanID, TaskID: e.TaskID, RunID: e.RunID, LineageID: e.LineageID, Role: e.Role, Stage: e.Stage, Tier: e.Tier}
	if e.Attempt != nil {
		r.Attempt = *e.Attempt
	}
	return r
}

func mapOne(w *writer, blobs eventlog.Blobs, ts map[string]string, e v2) error {
	switch e.Event {
	case "plan_added", "plan_revised", "plan_approved", "plan_rejected", "plan_reviewed", "plan_autonomy_revoked":
		return mapPlan(w, blobs, e)
	}
	if e.TaskID == "" {
		w.rep.Skipped[e.Event]++
		return nil
	}
	if e.Event == "task_queued" {
		ts[e.TaskID] = "queued"
		return w.emit(e.TS, "task_queued", eventlog.RunData{TaskRef: ref(e)})
	}
	prev, known := ts[e.TaskID]
	switch {
	case !known:
		w.rep.Skipped["unknown_task"]++
		return nil
	case prev == "cancelled" && e.Event != "task_cancelled":
		w.rep.Skipped["after_cancel"]++
		return nil
	}
	next := prev
	if tsStatuses[e.Status] {
		next = e.Status
	}
	if e.Event == "task_cancelled" {
		next = "cancelled"
	}
	ts[e.TaskID] = next
	if next == prev {
		w.rep.Skipped[e.Event]++ // review_claimed, release_rejected, …: no board move
		return nil
	}
	d := eventlog.RunData{TaskRef: ref(e), ErrorCode: e.ErrorCode, Harness: e.Harness, Model: e.Model,
		ContractSHA256: e.Contract, ArtifactsSHA256: e.Artifacts}
	switch next {
	case "released":
		id := fmt.Sprintf("v2-release-%s-s%d", e.TaskID, e.Seq)
		if err := w.emit(e.TS, "effect_proposed", eventlog.EffectData{TaskRef: ref(e), EffectID: id, Kind: "git.merge_pr"}); err != nil {
			return err
		}
		out, _ := json.Marshal(map[string]any{"imported": true, "approved_via": e.ApprovedVia, "quote_sha256": e.QuoteSHA256})
		return w.emit(e.TS, "effect_executed", eventlog.EffectData{TaskRef: ref(e), EffectID: id, Outcome: out})
	case "cancelled":
		return w.emit(e.TS, "task_cancelled", d)
	case "queued":
		typ := "requeued"
		switch {
		case prev == "blocked" || prev == "blocked_human" || prev == "blocked_founder":
			typ = "unblocked"
		case prev == "claimed" && e.Event == "RESULT_INVALID":
			typ = "result_invalid"
		case prev == "claimed":
			typ = "claim_expired"
		}
		return w.emit(e.TS, typ, d)
	case "verified_fail":
		d.MaxAttempts = math.MaxInt32 // v2 blocked explicitly; never auto-block on import
		return w.emit(e.TS, "verified_fail", d)
	case "blocked_founder":
		return w.emit(e.TS, "blocked_human", d)
	default: // claimed, submitted, verified_pass, blocked, blocked_human
		return w.emit(e.TS, next, d)
	}
}

func mapPlan(w *writer, blobs eventlog.Blobs, e v2) error {
	d := eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: e.PlanID, Tier: e.Tier}, PlanSHA256: e.PlanSHA256,
		ApprovedVia: e.ApprovedVia, QuoteSHA256: e.QuoteSHA256, Autonomous: e.Autonomous,
		ReviewVerdict: e.Verdict, ReviewedSHA256: e.Reviewed, ReviewerModel: e.Model}
	typ := e.Event
	if typ == "plan_revised" {
		typ = "plan_added"
	}
	if typ == "plan_added" && e.PlanBody != "" {
		h, err := blobs.Put([]byte(e.PlanBody))
		if err != nil {
			return err
		}
		if d.PlanSHA256 == "" {
			d.PlanSHA256 = h
		}
	}
	if typ != "plan_added" && w.b.Plans[e.PlanID] == nil {
		w.rep.Skipped["unknown_plan"]++
		return nil
	}
	return w.emit(e.TS, typ, d)
}
