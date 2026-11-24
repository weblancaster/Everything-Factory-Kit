package cli

import (
	"bytes"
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
	"regexp"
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
const askUsage = "efk ask \"<request>\" | --file <path|-> [--id ID] [--autonomous [--up-to reversible|irreversible|financial] [--confirm <token> [--quote Q | --via app]] | --autonomous --probe] [--dir D]"

func Ask(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", askUsage)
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
		auto := fs.Bool("autonomous", false, "grant autonomy: plan review approves the plan and its tasks self-approve effects up to --up-to")
		probe := fs.Bool("probe", false, "with --autonomous: only report what the applied config already self-approves")
		upTo := fs.String("up-to", "", "with --autonomous: highest reversibility agents may self-approve: reversible|irreversible|financial")
		confirm, quote := approvalFlags(fs)
		via := viaFlag(fs)
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return usage
		}
		if !*auto && (*probe || *upTo != "" || *confirm != "" || *quote != "" || *via != "") {
			return usage
		}
		if *auto && *probe {
			if pos != "" || *file != "" || *id != "" || *upTo != "" || *confirm != "" || *quote != "" {
				return usage
			}
			return e.askProbe(out)
		}
		if (pos == "") == (*file == "") {
			return usage
		}
		if *id != "" && !plan.ValidID(*id) {
			return efkerr.New("USAGE", "invalid --id "+strconv.Quote(*id)+": use letters, digits, '_' and '-'")
		}
		ceiling := *upTo
		if *auto && ceiling == "" {
			ceiling = board.CeilingReversible
		}
		if _, ok := board.CeilingRank(ceiling); !ok {
			return efkerr.New("USAGE", fmt.Sprintf("--up-to must be reversible, irreversible or financial (got %q)", ceiling))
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
		_, applied, cfgSHA, err := e.load(ctx)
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
		if *auto && reviewRole(applied) == "" {
			return efkerr.New("AUTONOMY_NEEDS_REVIEW", "an autonomous request needs a role with stage: PLAN_REVIEW in the applied config")
		}
		approves := "A human approves the plan before any of its tasks run."
		if *auto {
			approves = "Plan review approves this plan; a human granted autonomy."
		}
		desc := "Plan this request: " + req + "\n\n" +
			"Do not change code. Write the plan to plan.md in your artifacts dir (one `## <id>: <title>` heading per task, " +
			"its description below; first line `id: " + target + "`, then a line `# <short title>` naming the plan in a few words), " +
			"and list \"plan.md\" in result.json artifacts. " + plannerDepsRule + approves
		p := plan.Plan{ID: "ask-" + target, Title: plan.RequestTitle(req), Tasks: []plan.Task{{ID: "plan", Role: role, Description: desc}}}
		b, _ := json.Marshal(p)
		if !*auto {
			return e.addPlanAs(p.ID+".yaml", b, out, false, true)
		}
		item := askGrantItem(target, ceiling, req, cfgSHA)
		if *confirm == "" {
			sa, forced := selfApproveApplied(applied)
			return writeJSON(out, map[string]any{"plan_id": target, "ceiling": ceiling, "what": item.What, "token": item.Token,
				"self_approve_applied": sa, "kinds_forced_false": forced,
				"next": fmt.Sprintf("a human runs: efk ask --file <same request> --id %s --autonomous --up-to %s --confirm %s [--quote \"<your words>\" | --via app]", target, ceiling, item.Token)})
		}
		return e.addPlanGrant(p.ID+".yaml", b, out, false, true, func(*store.Tx) (*eventlog.RequestGrant, error) {
			proof, err := approver.Approve(ctx, item.request(), approve.Input{Confirm: *confirm, Quote: *quote, Via: *via})
			if err != nil {
				return nil, err
			}
			sum := sha256.Sum256(item.content)
			return &eventlog.RequestGrant{Ceiling: ceiling, ApprovalSHA256: hex.EncodeToString(sum[:]), Approval: proof}, nil
		})
	}
}

// askGrantItem is the approval item for an autonomous ask. The token binds the target plan id,
// the ceiling, the trimmed request and the applied config, so a token minted before a config
// change (or for other text) is stale.
func askGrantItem(target, ceiling, req, cfgSHA string) pendingItem {
	rs := sha256.Sum256([]byte(strings.TrimSpace(req)))
	c := []byte(fmt.Sprintf("ask_autonomous:%s:%s:%s:%s", target, ceiling, hex.EncodeToString(rs[:]), cfgSHA))
	what := fmt.Sprintf("run request %s autonomously: agents will approve the plan's tasks and self-approve effects up to %s without asking you; you will not review the task list", target, ceiling)
	return pendingItem{ID: "ask_autonomous:" + target, What: what, Token: approve.Token(c), content: c}
}

// askProbe is `efk ask --autonomous --probe`: what the applied config already self-approves, so
// the app can hide the option when everything is autonomous anyway. No token, no write.
func (e *cfgEnv) askProbe(out io.Writer) error {
	_, applied, _, err := e.load(context.Background())
	if err != nil {
		return err
	}
	if applied == nil {
		return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
	}
	sa, forced := selfApproveApplied(applied)
	return writeJSON(out, map[string]any{"self_approve_applied": sa, "kinds_forced_false": forced, "review_role": reviewRole(applied) != ""})
}

// plannerDepsRule teaches the planner the one way a dependency is expressed.
const plannerDepsRule = "Put a task's dependencies on a `depends_on: a, b` line directly under its `## <id>: <title>` heading; " +
	"prose such as \"depends on a\" is ignored by the engine and the plan is rejected. " +
	"A task that touches files another task also changes must depend on it. "

// MaxNoteChars caps `plan revise --note` (the app's reason limit).
const MaxNoteChars = 500

// reviseIDRe matches the planner plan ids `plan revise` creates: revise-<plan>-r<rev>[-<attempt>].
var reviseIDRe = regexp.MustCompile(`^revise-(.+)-r[0-9]+(-[0-9]+)?$`)

// revisePlan is `efk plan revise <id> [--note N]`: it sends a review-blocked plan back to the PLAN
// role. One write queues an internal planner plan revise-<id>-r<rev> whose task carries the plan
// text, every blocker, the notes and the owner's note. Its output revises <id> in place (ingestPlan
// → reviseInTx) and the review runs again; nothing here or there approves the plan. While a
// revision is live a second call is PLAN_EXISTS; after a failed one (blocked_human) it is
// cancelled and a new attempt revise-<id>-r<rev>-<n> is queued.
func (e *cfgEnv) revisePlan(id, note string, noteGiven bool, out io.Writer) error {
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot revise plans")
	}
	note = strings.TrimSpace(note)
	if n := utf8.RuneCountInString(note); noteGiven && (n == 0 || n > MaxNoteChars) {
		return efkerr.New("USAGE", fmt.Sprintf("--note must be 1-%d characters", MaxNoteChars))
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
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	pl := b.Plans[id]
	if pl == nil {
		return efkerr.New("PLAN_NOT_FOUND", "no plan "+id)
	}
	if (pl.Status != "draft" && pl.Status != "reviewed") || pl.Review == nil || pl.Review.Verdict != "BLOCK" {
		return efkerr.New("PLAN_NOT_BLOCKED", "plan "+id+" is "+pl.Status+" without a BLOCK review; only a review-blocked plan can be revised")
	}
	cur, err := LoadPlan(b, e.blobs(), id)
	if err != nil {
		return err
	}
	rev := max(pl.Revision, 1)
	base := fmt.Sprintf("revise-%s-r%d", id, rev)
	target, stale := base, ""
	for n := 2; ; n++ {
		t := b.Tasks[target+".plan"]
		if t == nil {
			break
		}
		switch t.Status {
		case board.StatusBlockedHuman:
			stale = target + ".plan"
		case board.StatusCancelled:
		default:
			return efkerr.New("PLAN_EXISTS", "plan "+id+" is already being revised ("+target+".plan is "+t.Status+")")
		}
		target = fmt.Sprintf("%s-%d", base, n)
	}
	desc := reviseDescription(cur, priorBlockers(e.blobs(), pl.Review), planNotes(e.blobs(), pl.Review), note)
	title := "Revise " + id
	if cur.Title != "" {
		title = "Revise: " + cur.Title
	}
	p := plan.Plan{ID: target, Title: title, Tasks: []plan.Task{{ID: "plan", Role: role, Description: desc}}}
	if stale != "" {
		if err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
			t := tx.Board.Tasks[stale]
			if t == nil || t.Status != board.StatusBlockedHuman {
				return nil
			}
			_, err := tx.Emit("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: stale, RunID: t.RunID, PlanID: t.PlanID}, ErrorCode: "PLAN_REVISE_RETRIED"})
			return err
		}); err != nil {
			return err
		}
	}
	raw, _ := json.Marshal(p)
	var res bytes.Buffer
	if err := e.addPlanAs(p.ID+".yaml", raw, &res, false, true); err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"plan_id": id, "revise_plan": target, "revise_task": target + ".plan", "revision": rev, "note": note != ""})
}

// reviseDescription is the revise planner's capsule: the plan as the reviewer saw it, the blockers
// to answer, the notes, the owner's note, and the rules ingest enforces.
func reviseDescription(p plan.Plan, blockers, notes []ReviewFinding, note string) string {
	var sb strings.Builder
	sb.WriteString("Revise plan " + p.ID + " so its review passes. Do not change code.\n\nThe plan as the reviewer saw it (blocker lines refer to these numbers):\n")
	sb.WriteString(numberLines(reviewPlanText(p)))
	sb.WriteString("---\nReview blockers to answer:\n")
	for _, f := range blockers {
		line := ""
		if f.Line != nil {
			line = fmt.Sprintf(" (line %d)", *f.Line)
		}
		fmt.Fprintf(&sb, "- %s%s: %s\n", f.ID, line, strings.TrimSpace(f.Text))
		sb.WriteString(recommendationLine(f))
	}
	if len(notes) > 0 {
		sb.WriteString("Review notes (context; no answer needed):\n")
		for _, f := range notes {
			fmt.Fprintf(&sb, "- %s: %s\n", f.ID, strings.TrimSpace(f.Text))
			sb.WriteString(recommendationLine(f))
		}
	}
	if note != "" {
		sb.WriteString("Owner note: " + note + "\n")
	}
	sb.WriteString("---\nWrite the whole revised plan to plan.md in your artifacts dir and list \"plan.md\" in result.json artifacts. " +
		"Keep the first line `id: " + p.ID + "` and its `# Title` line. Before the first task add one line `- <blocker id>: FIX|CONTEST <note>` " +
		"for every blocker above (FIX: what changed; CONTEST: why the blocker is wrong). A \"Recommended change\" line is the reviewer's advice: you may follow it or CONTEST it. A missing or unknown answer fails the revision. " +
		"Then one `## <id>: <title>` heading per task with its description. " + plannerDepsRule + "A human approves the plan only after the review passes.\n")
	return sb.String()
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
	revise := reviseIDRe.MatchString(t.PlanID)
	var revision int
	var reviewTask string
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		if revise {
			// A revise planner may only rewrite the plan it was asked to revise, still draft/reviewed.
			if m := reviseIDRe.FindStringSubmatch(t.PlanID); m[1] != p.ID {
				return efkerr.New("PLAN_INVALID", "the revision has id "+p.ID+"; keep `id: "+m[1]+"`")
			}
			pl := tx.Board.Plans[p.ID]
			if pl == nil || (pl.Status != "draft" && pl.Status != "reviewed") {
				return efkerr.New("PLAN_NOT_BLOCKED", "plan "+p.ID+" can no longer be revised")
			}
			if err := validateDeps(tx.Board, p, applied); err != nil {
				return err
			}
			var err error
			if revision, reviewTask, err = reviseInTx(tx, e, p, sha, reviewer, pl); err != nil {
				return err
			}
			_, err = tx.Emit("verified_pass", eventlog.RunData{TaskRef: ref})
			return err
		}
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
	if errors.As(err, &ee) && (ee.Code == "PLAN_EXISTS" || ee.Code == "PLAN_INVALID" ||
		(revise && (ee.Code == "PLAN_RESPONSES_INCOMPLETE" || ee.Code == "PLAN_NOT_BLOCKED" || strings.HasPrefix(ee.Code, "DEPENDENCY_")))) {
		return fail(ee.Code, ee.Message)
	}
	if err != nil {
		return nil, err
	}
	if revise {
		res := map[string]any{"task_id": t.TaskID, "status": board.StatusVerifiedPass, "revised_plan": p.ID, "revision": revision, "plan_sha256": sha}
		if reviewTask != "" {
			res["review_task"] = reviewTask
		}
		return res, nil
	}
	next := "efk plan show " + p.ID + "; efk pending; efk plan approve " + p.ID + " --confirm <token>"
	return map[string]any{"task_id": t.TaskID, "status": board.StatusVerifiedPass, "draft_plan": p.ID, "plan_sha256": sha, "next": next}, nil
}

// failPlan records a PLAN run as verified_fail with code.
func failPlan(e *cfgEnv, t *board.Task, code, msg string) (map[string]any, error) {
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	ref := eventlog.TaskRef{TaskID: t.TaskID, RunID: t.RunID, PlanID: t.PlanID, Role: t.Role}
	err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		// A failed revision is a human decision ("Revision failed"), not a silent requeue loop.
		if reviseIDRe.MatchString(t.PlanID) {
			_, err := tx.Emit("blocked_human", eventlog.RunData{TaskRef: ref, ErrorCode: code, Message: msg})
			return err
		}
		_, err := tx.Emit("verified_fail", eventlog.RunData{TaskRef: ref, ErrorCode: code, Message: msg})
		return err
	})
	if err != nil {
		return nil, err
	}
	status := board.StatusVerifiedFail
	if reviseIDRe.MatchString(t.PlanID) {
		status = board.StatusBlockedHuman
	}
	return map[string]any{"task_id": t.TaskID, "status": status, "error_code": code, "reason": msg}, nil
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

// approvableItem is the `plan:<id>` pending item a human approves, or the refusal approve returns.
func approvableItem(b board.Board, applied *config.Config, id string) (pendingItem, error) {
	pl := b.Plans[id]
	if pl != nil && (pl.Status == "draft" || pl.Status == "reviewed") && reviewRole(applied) != "" && !reviewPassedAtSHA(pl) {
		return pendingItem{}, efkerr.New("REVIEW_NOT_PASSED", "plan "+id+" cannot be approved: its review is "+reviewState(pl)+" (needs PASS at the current plan text)")
	}
	for _, it := range draftPlanItems(b, applied) {
		if it.ID == "plan:"+id {
			return it, nil
		}
	}
	return pendingItem{}, efkerr.New("PLAN_NOT_FOUND", "no draft plan "+id+" awaiting a decision")
}

// autonomousPlanItem is the item for approving plan id and running it autonomously up to ceiling.
// Its token binds the plain item (plan text and verdict), the ceiling and the applied config, so a
// plain token, another ceiling, a changed plan or a changed config is APPROVAL_STALE.
func autonomousPlanItem(plain pendingItem, id, ceiling, cfgSHA string) pendingItem {
	c := []byte(string(plain.content) + ":autonomous:" + ceiling + ":" + cfgSHA)
	what := fmt.Sprintf("approve plan %s and run it autonomously: its tasks are queued now and agents approve their own effects up to %s without asking you; kinds pinned to a human still wait for you", id, ceiling)
	return pendingItem{ID: plain.ID, What: what, Token: approve.Token(c), content: c}
}

// decidePlan is `efk plan approve <id> --confirm T [--quote Q | --via app]` / `efk plan reject <id>`:
// a human decision on a draft plan. Approval queues its tasks in the same write. With ceiling set
// (`--autonomous [--up-to C]`) the approval also turns auto-approve on for every task it queues,
// up to ceiling, carrying the human's approval; without --confirm that is a read-only preview.
func (e *cfgEnv) decidePlan(verb, id, confirm, quote, via, ceiling string, out io.Writer) error {
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot approve or reject plans")
	}
	ctx := context.Background()
	_, applied, cfgSHA, err := e.load(ctx)
	if err != nil {
		return err
	}
	if applied == nil {
		return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
	}
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	if ceiling != "" && confirm == "" {
		b, err := s.Board(ctx)
		if err != nil {
			return err
		}
		plain, err := approvableItem(b, applied, id)
		if err != nil {
			return err
		}
		item := autonomousPlanItem(plain, id, ceiling, cfgSHA)
		sa, forced := selfApproveApplied(applied)
		return writeJSON(out, map[string]any{"plan_id": id, "ceiling": ceiling, "what": item.What, "token": item.Token, "plan_token": plain.Token,
			"self_approve_applied": sa, "kinds_forced_false": forced,
			"next": fmt.Sprintf("a human runs: efk plan approve %s --autonomous --up-to %s --confirm %s [--quote \"<your words>\" | --via app]", id, ceiling, item.Token)})
	}
	var ids []string
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		pl := tx.Board.Plans[id]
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
		item, err := approvableItem(tx.Board, applied, id)
		if err != nil {
			return err
		}
		if ceiling != "" {
			// The token binds cfgSHA, read before this write took the lock: refuse if a config was
			// applied in between, so autonomy is never granted under a config the human did not see.
			if tx.Board.ConfigSHA256 != cfgSHA {
				return efkerr.New("APPROVAL_STALE", "the applied config changed while approving; run the preview again")
			}
			item = autonomousPlanItem(item, id, ceiling, cfgSHA)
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
			Quote: proof.Quote, QuoteSHA256: proof.QuoteSHA256, Override: override, Autonomous: ceiling == board.CeilingFinancial}); err != nil {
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
			if ceiling != "" {
				if _, err := tx.Emit("task_auto_approve_set", eventlog.AutoApproveData{TaskRef: eventlog.TaskRef{TaskID: tid}, Enabled: true, Ceiling: ceiling, Approval: proof}); err != nil {
					return err
				}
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
	res := map[string]any{"plan_id": id, "status": "approved", "queued": ids, "ts": time.Now().UTC().Format(time.RFC3339)}
	if ceiling != "" {
		res["auto_approve_ceiling"] = ceiling
	}
	return writeJSON(out, res)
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

// noteSet reports whether --note was passed (an empty --note is a usage error, not "no note").
func noteSet(fs *flag.FlagSet) bool {
	set := false
	fs.Visit(func(f *flag.Flag) { set = set || f.Name == "note" })
	return set
}
