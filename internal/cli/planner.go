package cli

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// PlanArtifacts are the files a PLAN-stage worker may write in its artifacts dir, in order.
var PlanArtifacts = []string{"plan.md", "plan.yaml"}

// planRole is the first (sorted) role with stage PLAN, or "".
func planRole(c *config.Config) string {
	var ids []string
	for id, r := range c.Roles {
		if r.Stage == "PLAN" {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	if len(ids) == 0 {
		return ""
	}
	return ids[0]
}

// Ask implements `efk ask "<request>"`: queue a planning task for the PLAN role. The daemon runs
// the planner's harness; the plan it writes becomes a DRAFT plan (plan_added) that a human
// approves with `efk plan approve <id> --confirm <token>` before any task is queued.
func Ask(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk ask \"<request>\" | --file <path|-> [--id ID] [--dir D]")
		var pos string
		if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
			pos, args = args[0], args[1:]
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("ask", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		id := fs.String("id", "", "id of the plan to produce (default: slug of the request)")
		file := fs.String("file", "", "read the request from a file, or - for stdin (max 64 KB)")
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return usage
		}
		if (pos == "") == (*file == "") {
			return usage
		}
		if *id != "" && !plan.ValidID(*id) {
			return efkerr.New("USAGE", "invalid --id "+strconv.Quote(*id)+": use letters, digits, '_' and '-'")
		}
		req := pos
		if *file != "" {
			b, err := readAskFile(*file)
			if err != nil {
				return err
			}
			req = string(b)
		}
		req = strings.TrimSpace(req)
		if req == "" {
			return usage
		}
		if isWorker() {
			return efkerr.New("WORKER_FORBIDDEN", "workers cannot ask for plans")
		}
		ctx := context.Background()
		_, applied, _, err := e.load(ctx)
		if err != nil {
			return err
		}
		if applied == nil {
			return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
		}
		role := planRole(applied)
		if role == "" {
			return efkerr.New("PLAN_ROLE_MISSING", "no role with stage: PLAN in the applied config")
		}
		target := *id
		if target == "" {
			target = askTarget(req)
		}
		desc := "Plan this request: " + req + "\n\n" +
			"Do not change code. Write the plan to plan.md in your artifacts dir (one `## <id>: <title>` heading per task, " +
			"its description below; first line `id: " + target + "`, then a line `# <short title>` naming the plan in a few words), " +
			"and list \"plan.md\" in result.json artifacts. " +
			"A human approves the plan before any of its tasks run."
		p := plan.Plan{ID: "ask-" + target, Title: plan.RequestTitle(req), Tasks: []plan.Task{{ID: "plan", Role: role, Description: desc}}}
		b, _ := json.Marshal(p)
		return e.addPlanAs(p.ID+".yaml", b, out, false, true)
	}
}

// askStdin is what `ask --file -` reads; tests swap it.
var askStdin io.Reader = os.Stdin

// MaxAskBytes caps a request read with --file (the app sends the same limit).
const MaxAskBytes = 64 << 10

// readAskFile reads a request from path (or stdin for "-"): at most MaxAskBytes of UTF-8.
func readAskFile(arg string) ([]byte, error) {
	var r io.Reader = askStdin
	if arg != "-" {
		f, err := os.Open(arg)
		if err != nil {
			return nil, efkerr.New("ASK_INVALID", err.Error())
		}
		defer f.Close()
		r = f
	}
	b, err := io.ReadAll(io.LimitReader(r, MaxAskBytes+1))
	if err != nil {
		return nil, efkerr.New("ASK_INVALID", err.Error())
	}
	if len(b) > MaxAskBytes {
		return nil, efkerr.New("ASK_INVALID", "request is larger than 64 KB")
	}
	if !utf8.Valid(b) {
		return nil, efkerr.New("ASK_INVALID", "request is not valid UTF-8")
	}
	return b, nil
}

// askTarget is the plan id for a request: its slug, or request-<first 8 hex of sha256> when the
// request has no [a-z0-9] (deterministic, so re-asking the same text hits PLAN_EXISTS).
func askTarget(req string) string {
	if s := plan.Slug(req); s != "" {
		return s
	}
	sum := sha256.Sum256([]byte(req))
	return "request-" + hex.EncodeToString(sum[:])[:8]
}

// ingestPlan closes a submitted PLAN-stage task: it reads the plan the worker wrote, validates it
// against the applied roles and records it as a draft (plan_added, never approved here), then
// marks the planning task verified_pass. A missing or invalid plan fails verification.
func ingestPlan(e *cfgEnv, t *board.Task) (map[string]any, error) {
	ctx := context.Background()
	_, applied, _, err := e.load(ctx)
	if err != nil || applied == nil {
		return nil, efkerr.New("CONFIG_NOT_APPLIED", "no applied config")
	}
	var body []byte
	var name string
	for _, n := range PlanArtifacts {
		p := filepath.Join(filepath.Clean(e.dir), "artifacts", t.RunID, n)
		if b, err := os.ReadFile(p); err == nil {
			body, name = b, n
			break
		}
	}
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	ref := eventlog.TaskRef{TaskID: t.TaskID, RunID: t.RunID, PlanID: t.PlanID, Role: t.Role}
	fail := func(code, msg string) (map[string]any, error) { return failPlan(e, t, code, msg) }
	if body == nil {
		return fail("PLAN_MISSING", "the planner wrote no plan.md / plan.yaml in its artifacts dir")
	}
	p, err := plan.Parse(name, body, produceRole(applied))
	if err != nil {
		return fail("PLAN_INVALID", err.Error())
	}
	for _, pt := range p.Tasks {
		if r, ok := applied.Roles[pt.Role]; !ok || r.Stage == "PLAN" || r.Stage == "PLAN_REVIEW" {
			return fail("PLAN_INVALID", fmt.Sprintf("task %s: role %q is not a non-PLAN, non-PLAN_REVIEW role in the applied config", pt.ID, pt.Role))
		}
	}
	reviewer := reviewRole(applied)
	if _, ok := p.Find(reviewTaskSuffix); ok && reviewer != "" {
		return fail("PLAN_INVALID", "task id \""+reviewTaskSuffix+"\" is reserved for the plan review")
	}
	canon, _ := json.Marshal(p)
	sha, err := e.blobs().Put(canon)
	if err != nil {
		return nil, err
	}
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		if tx.Board.Plans[p.ID] != nil {
			return efkerr.New("PLAN_EXISTS", "plan "+p.ID+" already exists")
		}
		if err := validateDeps(tx.Board, p, applied); err != nil {
			return err
		}
		if _, err := tx.Emit("plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: p.ID, Tier: p.Tier}, PlanSHA256: sha,
			Reason: "planner:" + t.TaskID}); err != nil {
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
		}
		_, err := tx.Emit("verified_pass", eventlog.RunData{TaskRef: ref})
		return err
	})
	var ee *efkerr.Error
	if errors.As(err, &ee) && (ee.Code == "PLAN_EXISTS" || ee.Code == "PLAN_INVALID") {
		return fail(ee.Code, ee.Message)
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"task_id": t.TaskID, "status": board.StatusVerifiedPass, "draft_plan": p.ID, "plan_sha256": sha,
		"next": "efk plan show " + p.ID + "; efk pending; efk plan approve " + p.ID + " --confirm <token>"}, nil
}

// failPlan records a PLAN run as verified_fail with code.
func failPlan(e *cfgEnv, t *board.Task, code, msg string) (map[string]any, error) {
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	ref := eventlog.TaskRef{TaskID: t.TaskID, RunID: t.RunID, PlanID: t.PlanID, Role: t.Role}
	err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		_, err := tx.Emit("verified_fail", eventlog.RunData{TaskRef: ref, ErrorCode: code, Message: msg})
		return err
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"task_id": t.TaskID, "status": board.StatusVerifiedFail, "error_code": code, "reason": msg}, nil
}

// reviewPassedAtSHA: the plan's latest review is PASS and covers the plan's current text.
func reviewPassedAtSHA(p *board.Plan) bool {
	return p.Review != nil && p.Review.Verdict == "PASS" && p.Review.ReviewedSHA256 == p.PlanSHA256
}

// draftPlanItems lists planner-written plans awaiting a human yes (token binds id + plan sha).
func draftPlanItems(b board.Board, applied *config.Config) []pendingItem {
	var items []pendingItem
	for id, p := range b.Plans {
		if (p.Status == "draft" || p.Status == "reviewed") && !reviewRunning(b, id, applied) {
			verdict := ""
			gated := reviewRole(applied) != ""
			if gated && !reviewPassedAtSHA(p) {
				// Not approvable: a BLOCK plan is listed (no token) with its revise command; others are hidden.
				if p.Review != nil && p.Review.Verdict == "BLOCK" {
					items = append(items, pendingItem{ID: "plan-blocked:" + id, ReviewVerdict: "BLOCK", Blockers: p.Review.BlockerCount,
						What: "plan " + id + " is blocked by its review (efk plan show " + id + "); revise it: efk plan add " + id + " --file <plan.md> (or answer blockers with --responses)"})
				}
				continue
			}
			it := pendingItem{ID: "plan:" + id, What: "approve plan " + id + " (efk plan show " + id + ")"}
			it.ReviewVerdict = "none"
			if p.Review != nil {
				verdict = p.Review.Verdict
				it.ReviewVerdict, it.Blockers = verdict, p.Review.BlockerCount
			}
			it.content = []byte("plan:" + id + ":" + p.PlanSHA256 + ":" + verdict)
			it.Token = approve.Token(it.content)
			items = append(items, it)
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items
}

// approvePlan is `efk plan approve <id> --confirm T [--quote Q]` / `efk plan reject <id>`:
// a human decision on a draft plan. Approval queues its tasks in the same write.
func (e *cfgEnv) decidePlan(verb, id, confirm, quote, via string, out io.Writer) error {
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot approve or reject plans")
	}
	ctx := context.Background()
	_, applied, _, err := e.load(ctx)
	if err != nil {
		return err
	}
	if applied == nil {
		return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
	}
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	var ids []string
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		var item *pendingItem
		for _, it := range draftPlanItems(tx.Board, applied) {
			if it.ID == "plan:"+id {
				item = &it
			}
		}
		pl := tx.Board.Plans[id]
		if verb != "reject" && pl != nil && (pl.Status == "draft" || pl.Status == "reviewed") && reviewRole(applied) != "" && !reviewPassedAtSHA(pl) {
			return efkerr.New("REVIEW_NOT_PASSED", "plan "+id+" cannot be approved: its review is "+reviewState(pl)+" (needs PASS at the current plan text)")
		}
		ref := eventlog.TaskRef{PlanID: id}
		if verb == "reject" {
			// Looked up directly: a plan whose review is still running is hidden from pending but can be rejected.
			if pl == nil || (pl.Status != "draft" && pl.Status != "reviewed") {
				return efkerr.New("PLAN_NOT_FOUND", "no draft plan "+id+" awaiting a decision")
			}
			if _, err := tx.Emit("plan_rejected", eventlog.PlanData{TaskRef: ref, PlanSHA256: pl.PlanSHA256, Reason: quote}); err != nil {
				return err
			}
			if rt := tx.Board.Tasks[reviewTaskID(id)]; rt != nil && reviewTaskLive(rt) {
				_, err := tx.Emit("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: rt.TaskID, RunID: rt.RunID, PlanID: id}, ErrorCode: "PLAN_REVIEW_STALE"})
				return err
			}
			return nil
		}
		if item == nil {
			return efkerr.New("PLAN_NOT_FOUND", "no draft plan "+id+" awaiting a decision")
		}
		proof, err := approver.Approve(ctx, item.request(), approve.Input{Confirm: confirm, Quote: quote, Via: via})
		if err != nil {
			return err
		}
		p, err := LoadPlan(tx.Board, e.blobs(), id)
		if err != nil {
			return err
		}
		if err := validateDeps(tx.Board, p, applied); err != nil {
			return err
		}
		ref.Tier = p.Tier
		override := pl.Review != nil && pl.Review.Verdict == "BLOCK"
		if _, err := tx.Emit("plan_approved", eventlog.PlanData{TaskRef: ref, PlanSHA256: pl.PlanSHA256, ApprovedVia: proof.ApprovedVia,
			Quote: proof.Quote, QuoteSHA256: proof.QuoteSHA256, Override: override}); err != nil {
			return err
		}
		for _, t := range p.Tasks {
			tid := id + "." + t.ID
			r, ok := applied.Roles[t.Role]
			if !ok {
				return efkerr.New("PLAN_INVALID", fmt.Sprintf("task %s: role %q is no longer in the applied config", t.ID, t.Role))
			}
			if tx.Board.Tasks[tid] != nil {
				return efkerr.New("PLAN_EXISTS", "task "+tid+" already exists")
			}
			if _, err := tx.Emit("task_queued", planTaskRef(p, t, r.Stage)); err != nil {
				return err
			}
			ids = append(ids, tid)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if verb == "reject" {
		return writeJSON(out, map[string]any{"plan_id": id, "status": "rejected"})
	}
	return writeJSON(out, map[string]any{"plan_id": id, "status": "approved", "queued": ids, "ts": time.Now().UTC().Format(time.RFC3339)})
}

func reviewState(p *board.Plan) string {
	switch {
	case p.Review == nil:
		return "missing or running"
	case p.Review.Verdict != "PASS":
		return p.Review.Verdict
	}
	return "stale (reviewed an older version)"
}
