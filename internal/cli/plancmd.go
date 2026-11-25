package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// Plan implements `efk plan add <file> | show <id>`. A plan added by a human (never a worker)
// is approved and its tasks queued in one write: adding it IS the human's go-ahead. Effects the
// tasks propose are still gated by policy and approvals. Task ids are <plan>.<task>.
func Plan(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk plan add <file.md|file.yaml> | show <plan_id> | check-review <review.json> [--plan <plan_id>] | approve <plan_id> [--autonomous [--up-to reversible|irreversible|financial]] --confirm <token> [--quote Q | --via app] | approve <plan_id> --autonomous [--up-to C] (preview: prints the token) | reject <plan_id> [--quote Q] | revise <plan_id> [--note N]  [--dir D]")
		if len(args) < 2 {
			return usage
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("plan", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		confirm, quote := approvalFlags(fs)
		via := viaFlag(fs)
		planFlag := fs.String("plan", "", "plan id the review is of (check-review; default: the run's plan)")
		note := fs.String("note", "", "revise: the owner's note for the planner (1-500 characters)")
		auto := fs.Bool("autonomous", false, "approve: also turn auto-approve on for every task the plan queues, up to --up-to (run it autonomously); without --confirm, print the token")
		upTo := fs.String("up-to", "", "with approve --autonomous: reversible|irreversible|financial (default reversible)")
		if err := fs.Parse(args[2:]); err != nil || fs.NArg() > 0 {
			return usage
		}
		if (*upTo != "" && !*auto) || (*auto && args[0] != "approve") {
			return usage
		}
		ceiling := ""
		if *auto {
			if ceiling = *upTo; ceiling == "" {
				ceiling = board.CeilingReversible
			}
			if _, ok := board.CeilingRank(ceiling); !ok {
				return efkerr.New("USAGE", fmt.Sprintf("--up-to must be reversible, irreversible or financial (got %q)", ceiling))
			}
		}
		switch args[0] {
		case "approve", "reject":
			return e.decidePlan(args[0], args[1], *confirm, *quote, *via, ceiling, out)
		case "add":
			b, err := os.ReadFile(args[1])
			if err != nil {
				return efkerr.New("PLAN_INVALID", err.Error())
			}
			return e.addPlan(args[1], b, out, true)
		case "show":
			return e.showPlan(args[1], out)
		case "revise":
			return e.revisePlan(args[1], *note, noteSet(fs), out)
		case "check-review":
			return e.checkReview(args[1], *planFlag, out)
		}
		return usage
	}
}

// reviseInTx revises draft/reviewed plan p in place: p must answer every blocker of the plan's last
// review (or, for a draft not yet re-reviewed, of its prior review), then plan_revised, the stale
// review cancelled and the review queued again. Used by `plan add` and the revise planner's ingest.
func reviseInTx(tx *store.Tx, e *cfgEnv, p plan.Plan, sha, reviewer string, pl *board.Plan) (int, string, error) {
	ref := eventlog.TaskRef{PlanID: p.ID, Tier: p.Tier}
	last := pl.Review
	if last == nil {
		last = pl.PriorReview
	}
	if err := checkResponses(p, priorBlockers(e.blobs(), last)); err != nil {
		return 0, "", err
	}
	if _, err := tx.Emit("plan_revised", eventlog.PlanData{TaskRef: ref, PlanSHA256: sha}); err != nil {
		return 0, "", err
	}
	revision := tx.Board.Plans[p.ID].Revision
	rid := reviewTaskID(p.ID)
	if rt := tx.Board.Tasks[rid]; rt != nil && rt.Status != board.StatusCancelled {
		if _, err := tx.Emit("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: rid, RunID: rt.RunID, PlanID: p.ID}, ErrorCode: "PLAN_REVIEW_STALE"}); err != nil {
			return 0, "", err
		}
	}
	if reviewer == "" {
		return revision, "", nil
	}
	if _, err := tx.Emit("task_queued", eventlog.TaskRef{PlanID: p.ID, TaskID: rid, Role: reviewer, Tier: p.Tier, Stage: "PLAN_REVIEW"}); err != nil {
		return 0, "", err
	}
	return revision, rid, nil
}

// TaskAdd implements `efk task add <id> "<description>" [--role R]`: a one-task plan.
func TaskAdd(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		if len(args) > 0 && args[0] == "show" {
			return taskShow(args[1:], out, errw)
		}
		if len(args) > 0 && args[0] == "auto-approve" {
			return taskAutoApprove(args[1:], out, errw)
		}
		if len(args) > 0 && args[0] == "log" {
			return taskLog(args[1:], out, errw)
		}
		usage := efkerr.New("USAGE", "efk task add <task_id> \"<description>\" [--role R] [--dir D] | show <task_id> | log <task_id> [--run R] | auto-approve <task_id> on|off")
		if len(args) < 3 || args[0] != "add" {
			return usage
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("task", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		role := fs.String("role", "", "role (default: the config's PRODUCE role)")
		if err := fs.Parse(args[3:]); err != nil || fs.NArg() > 0 {
			return usage
		}
		p := plan.Plan{ID: args[1], Tasks: []plan.Task{{ID: "do", Role: *role, Description: args[2]}}}
		b, _ := json.Marshal(p)
		return e.addPlan(args[1]+".yaml", b, out, false)
	}
}

// produceRole is the default role for plan tasks: the first (sorted) PRODUCE role, else the
// first role that names no stage. Ids starting with wf- (compiled workflow roles) never qualify.
func produceRole(c *config.Config) string {
	var ids, unstaged []string
	for id, r := range c.Roles {
		if strings.HasPrefix(id, "wf-") { // reserved for compiled workflow roles
			continue
		}
		if r.Stage == "PRODUCE" {
			ids = append(ids, id)
		} else if r.Stage == "" {
			unstaged = append(unstaged, id)
		}
	}
	if len(ids) == 0 {
		ids = unstaged
	}
	sort.Strings(ids)
	if len(ids) == 0 {
		return ""
	}
	return ids[0]
}

// addPlan records a plan and queues its tasks. With review true and a PLAN_REVIEW role applied,
// the plan stays a draft and a `<plan>.plan-review` task is queued instead of the plan's tasks.
func (e *cfgEnv) addPlan(name string, body []byte, out io.Writer, review bool) error {
	return e.addPlanAs(name, body, out, review, false)
}

// addPlanAs is addPlan. Re-adding the id of a draft or reviewed plan revises it in place
// (plan_revised): the text must answer every blocker of its last review (checkResponses), the old
// review moves to prior_review, and the plan review runs again. internal is true only for the `efk ask` planning task (the one PLAN-role task a plan may hold).
func (e *cfgEnv) addPlanAs(name string, body []byte, out io.Writer, review, internal bool) error {
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot add plans; propose follow-up work in result.json summary")
	}
	ctx := context.Background()
	_, applied, _, err := e.load(ctx)
	if err != nil {
		return err
	}
	if applied == nil {
		return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
	}
	p, err := plan.Parse(name, body, produceRole(applied))
	if err != nil {
		return err
	}
	for _, t := range p.Tasks {
		r, ok := applied.Roles[t.Role]
		if !ok {
			return efkerr.New("PLAN_INVALID", fmt.Sprintf("task %s: role %q is not in the applied config", t.ID, t.Role))
		}
		if r.Stage == "PLAN_REVIEW" || (r.Stage == "PLAN" && !internal) {
			return efkerr.New("PLAN_INVALID", fmt.Sprintf("task %s: role %q has stage %s, which plan tasks may not use", t.ID, t.Role, r.Stage))
		}
	}
	reviewer := ""
	if review {
		reviewer = reviewRole(applied)
	}
	if reviewer != "" {
		if _, ok := p.Find(reviewTaskSuffix); ok {
			return efkerr.New("PLAN_INVALID", "task id \""+reviewTaskSuffix+"\" is reserved for the plan review")
		}
	}
	canon, _ := json.Marshal(p)
	sha, err := e.blobs().Put(canon)
	if err != nil {
		return err
	}
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	var ids []string
	var reviewTask string
	revision := 0
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		ref := eventlog.TaskRef{PlanID: p.ID, Tier: p.Tier}
		if err := validateDeps(tx.Board, p, applied); err != nil {
			return err
		}
		if pl := tx.Board.Plans[p.ID]; pl != nil {
			if internal || (pl.Status != "draft" && pl.Status != "reviewed") {
				return efkerr.New("PLAN_EXISTS", "plan "+p.ID+" already added ("+pl.Status+"); give the new plan another id")
			}
			var rerr error
			revision, reviewTask, rerr = reviseInTx(tx, e, p, sha, reviewer, pl)
			return rerr
		}
		if err := checkResponses(p, nil); err != nil {
			return err
		}
		if _, err := tx.Emit("plan_added", eventlog.PlanData{TaskRef: ref, PlanSHA256: sha}); err != nil {
			return err
		}
		if reviewer != "" {
			rid := reviewTaskID(p.ID)
			if tx.Board.Tasks[rid] != nil {
				return efkerr.New("PLAN_EXISTS", "task "+rid+" already exists")
			}
			if _, err := tx.Emit("task_queued", eventlog.TaskRef{PlanID: p.ID, TaskID: rid, Role: reviewer, Tier: p.Tier, Stage: "PLAN_REVIEW"}); err != nil {
				return err
			}
			reviewTask = rid
			return nil
		}
		if _, err := tx.Emit("plan_approved", eventlog.PlanData{TaskRef: ref, PlanSHA256: sha, ApprovedVia: "plan_add"}); err != nil {
			return err
		}
		for _, t := range p.Tasks {
			id := p.ID + "." + t.ID
			if tx.Board.Tasks[id] != nil {
				return efkerr.New("PLAN_EXISTS", "task "+id+" already exists")
			}
			if _, err := tx.Emit("task_queued", planTaskRef(p, t, applied.Roles[t.Role].Stage)); err != nil {
				return err
			}
			ids = append(ids, id)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if revision > 0 {
		res := map[string]any{"plan_id": p.ID, "plan_sha256": sha, "tier": p.Tier, "revision": revision, "status": "draft"}
		if reviewTask != "" {
			res["review_task"] = reviewTask
		}
		return writeJSON(out, res)
	}
	if reviewTask != "" {
		return writeJSON(out, map[string]any{"plan_id": p.ID, "plan_sha256": sha, "tier": p.Tier, "review_task": reviewTask})
	}
	return writeJSON(out, map[string]any{"plan_id": p.ID, "plan_sha256": sha, "tier": p.Tier, "queued": ids})
}

// LoadPlan returns the plan recorded for planID (the blob bound at plan_add).
func LoadPlan(b board.Board, blobs eventlog.Blobs, planID string) (plan.Plan, error) {
	var p plan.Plan
	pl := b.Plans[planID]
	if pl == nil {
		return p, efkerr.New("PLAN_NOT_FOUND", "no plan "+planID)
	}
	raw, err := blobs.Get(pl.PlanSHA256)
	if err != nil {
		return p, err
	}
	return p, json.Unmarshal(raw, &p)
}

// taskDescription is the plan text for task t ("" when it has no plan, e.g. seeded tasks).
func taskDescription(b board.Board, blobs eventlog.Blobs, t *board.Task) string {
	if t.PlanID == "" {
		return ""
	}
	p, err := LoadPlan(b, blobs, t.PlanID)
	if err != nil {
		return ""
	}
	if t.Stage == "PLAN_REVIEW" {
		var prior []ReviewFinding
		if pl := b.Plans[t.PlanID]; pl != nil {
			prior = priorBlockers(blobs, pl.PriorReview)
		}
		return reviewDescription(p, prior)
	}
	pt, _ := p.Find(strings.TrimPrefix(t.TaskID, t.PlanID+"."))
	return pt.Description
}

// planContextSection is the "## Plan context" capsule section for a plan task: the plan-wide
// text before its first task ("" when the task has no plan or the plan no preamble).
func planContextSection(b board.Board, blobs eventlog.Blobs, t *board.Task) string {
	if t.PlanID == "" {
		return ""
	}
	p, err := LoadPlan(b, blobs, t.PlanID)
	if err != nil || p.Context == "" {
		return ""
	}
	return "\n\n## Plan context\n\n" + p.Context
}

func (e *cfgEnv) showPlan(id string, out io.Writer) error {
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	p, err := LoadPlan(b, e.blobs(), id)
	if err != nil {
		return err
	}
	status := map[string]string{}
	deps := map[string]any{}
	for _, t := range p.Tasks {
		if bt := b.Tasks[id+"."+t.ID]; bt != nil {
			status[t.ID] = bt.Status
		}
		if full := p.FullDeps(t); len(full) > 0 {
			waiting := []string{}
			for _, d := range full {
				if dt := b.Tasks[d]; dt == nil || dt.Status != board.StatusReleased {
					waiting = append(waiting, d)
				}
			}
			deps[t.ID] = map[string]any{"depends_on": full, "waiting_on": waiting}
		}
	}
	res := map[string]any{"plan": p, "status": b.Plans[id].Status, "tasks": status, "title": p.Title}
	if len(deps) > 0 {
		res["dependencies"] = deps
	}
	addFindings(res, e.blobs(), b.Plans[id])
	if rev := b.Plans[id].Revision; rev > 0 {
		res["revision"] = rev
	}
	// Additive (desktop planning view): who wrote it, autonomy, and its plan_* events.
	if o := b.Plans[id].Origin; o != "" {
		res["origin"] = o
	}
	if b.Plans[id].Autonomous {
		res["autonomous"] = true
	}
	evs, err := planEvents(ctx, s, id)
	if err != nil {
		return err
	}
	res["events"] = evs
	return writeJSON(out, res)
}

// planEvents lists plan id's plan_* events oldest first; plan_reviewed carries its verdict.
func planEvents(ctx context.Context, s store.Store, id string) ([]timelineEvent, error) {
	evs := []timelineEvent{}
	err := s.Tail(ctx, 0, func(ev eventlog.Event) error {
		var d eventlog.PlanData
		if !strings.HasPrefix(ev.Type, "plan_") || json.Unmarshal(ev.Data, &d) != nil || d.PlanID != id {
			return nil
		}
		evs = append(evs, timelineEvent{Type: ev.Type, At: ev.TS.UTC().Format(time.RFC3339), Verdict: d.ReviewVerdict})
		return nil
	})
	return evs, err
}

// taskPlan is the `plan` object of `efk task show`: the task's stored plan in the shape the
// desktop panel reads. nil when the task has no plan or the plan is not stored.
func taskPlan(b board.Board, blobs eventlog.Blobs, t *board.Task) map[string]any {
	if t == nil || t.PlanID == "" || b.Plans[t.PlanID] == nil {
		return nil
	}
	p, err := LoadPlan(b, blobs, t.PlanID)
	if err != nil {
		return nil
	}
	status := map[string]string{}
	list := []map[string]any{}
	for _, pt := range p.Tasks {
		if bt := b.Tasks[t.PlanID+"."+pt.ID]; bt != nil {
			status[pt.ID] = bt.Status
		}
		row := map[string]any{"id": pt.ID, "role": pt.Role, "description": pt.Description, "depends_on": p.FullDeps(pt)}
		if row["depends_on"] == nil {
			row["depends_on"] = []string{}
		}
		list = append(list, row)
	}
	pl := b.Plans[t.PlanID]
	res := map[string]any{"id": t.PlanID, "title": p.Title, "status": pl.Status, "tier": p.Tier, "context": p.Context, "tasks": status, "task_list": list}
	if pl.Review != nil {
		res["review"] = pl.Review
	}
	addFindings(res, blobs, pl)
	return res
}

// splitFindings reads review r's findings blob once and splits it by severity. ok is false when
// the review has findings (blocker_count+note_count > 0) that cannot be read or decoded.
func splitFindings(blobs eventlog.Blobs, r *board.PlanReview) (blockers, notes []ReviewFinding, ok bool) {
	if r.BlockerCount+r.NoteCount == 0 {
		return nil, nil, true
	}
	if r.FindingsSHA256 == "" {
		return nil, nil, false
	}
	raw, err := blobs.Get(r.FindingsSHA256)
	if err != nil {
		return nil, nil, false
	}
	var fs []ReviewFinding
	if json.Unmarshal(raw, &fs) != nil {
		return nil, nil, false
	}
	for _, f := range fs {
		if f.Severity == "blocker" {
			blockers = append(blockers, f)
		} else {
			notes = append(notes, f)
		}
	}
	return blockers, notes, true
}

// addFindings adds the reviewer findings of plan pl to res (additive fields): blockers/notes of the
// current review; in the re-review state (no review, prior set) prior_review, prior_blockers and
// prior_notes; findings_unavailable when the review in use has findings that cannot be read.
func addFindings(res map[string]any, blobs eventlog.Blobs, pl *board.Plan) {
	if pl == nil {
		return
	}
	r, pre := pl.Review, ""
	if r == nil && pl.PriorReview != nil {
		r, pre = pl.PriorReview, "prior_"
		res["prior_review"] = r
	} else if r != nil {
		res["review"] = r
	}
	if r == nil {
		return
	}
	bl, ns, ok := splitFindings(blobs, r)
	if !ok {
		res["findings_unavailable"] = true
		return
	}
	if len(bl) > 0 {
		res[pre+"blockers"] = bl
	}
	if len(ns) > 0 {
		res[pre+"notes"] = ns
	}
}
