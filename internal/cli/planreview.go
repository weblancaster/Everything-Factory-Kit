package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// reviewTaskSuffix is the task id (under the plan) of a plan's review task: `<plan>.plan-review`.
const reviewTaskSuffix = "plan-review"

func reviewTaskID(planID string) string { return planID + "." + reviewTaskSuffix }

// reviewRole is the first (sorted) role with stage PLAN_REVIEW, or "" (gate off).
func reviewRole(c *config.Config) string {
	if c == nil {
		return ""
	}
	var ids []string
	for id, r := range c.Roles {
		if r.Stage == "PLAN_REVIEW" {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	if len(ids) == 0 {
		return ""
	}
	return ids[0]
}

// reviewTaskLive: the review task can still move (not released/cancelled).
func reviewTaskLive(t *board.Task) bool {
	switch t.Status {
	case board.StatusQueued, board.StatusClaimed, board.StatusSubmitted, board.StatusVerifiedFail,
		board.StatusBlocked, board.StatusBlockedHuman:
		return true
	}
	return false
}

// reviewRunning: the plan's review is queued, claimed, submitted or between retries, so the
// plan's approval item is hidden from pending. False once the role is gone.
func reviewRunning(b board.Board, planID string, applied *config.Config) bool {
	if reviewRole(applied) == "" {
		return false
	}
	t := b.Tasks[reviewTaskID(planID)]
	if t == nil || t.Stage != "PLAN_REVIEW" {
		return false
	}
	switch t.Status {
	case board.StatusQueued, board.StatusClaimed, board.StatusSubmitted, board.StatusVerifiedFail:
		return true
	}
	return false
}

// reviewDescription is the capsule text of a PLAN_REVIEW task: the plan with numbered lines, then
// fixed instructions. Blockers cite those numbers ("line") so the reviewer never has to copy text.
// A revised plan also gets the previous review's blockers (their line numbers refer to the
// previous text); the plan's own response lines are part of the numbered plan text.
func reviewDescription(p plan.Plan, prior []ReviewFinding) string {
	return numberLines(reviewPlanText(p)) + priorSection(prior) + reviewInstructions()
}

func priorSection(prior []ReviewFinding) string {
	if len(prior) == 0 {
		return ""
	}
	var sb strings.Builder
	sb.WriteString("---\nPrevious review blockers (line numbers refer to the previous revision). The plan's \"Responses\" answer them; " +
		"check each fix is real and each CONTEST is sound, and raise a blocker again if not:\n")
	for _, f := range prior {
		fmt.Fprintf(&sb, "- %s: %s\n", f.ID, strings.TrimSpace(f.Text))
	}
	return sb.String()
}

// priorBlockers is the blocker findings of review r ("" / nil / unreadable blob: none).
func priorBlockers(blobs eventlog.Blobs, r *board.PlanReview) []ReviewFinding {
	if r == nil || r.FindingsSHA256 == "" || r.BlockerCount == 0 {
		return nil
	}
	raw, err := blobs.Get(r.FindingsSHA256)
	if err != nil {
		return nil
	}
	var fs, out []ReviewFinding
	if json.Unmarshal(raw, &fs) != nil {
		return nil
	}
	for _, f := range fs {
		if f.Severity == "blocker" {
			out = append(out, f)
		}
	}
	return out
}

// checkResponses: p answers exactly the blocker ids of prior (none when there is no prior review).
func checkResponses(p plan.Plan, prior []ReviewFinding) error {
	want := map[string]bool{}
	for _, f := range prior {
		want[f.ID] = true
	}
	got := map[string]bool{}
	for _, r := range p.Responses {
		if !want[r.ID] {
			if len(prior) == 0 {
				return efkerr.New("PLAN_RESPONSES_INCOMPLETE", "response "+r.ID+": the plan has no previous review blockers to answer")
			}
			return efkerr.New("PLAN_RESPONSES_INCOMPLETE", "response "+r.ID+": not a blocker of the previous review")
		}
		got[r.ID] = true
	}
	var missing []string
	for _, f := range prior {
		if !got[f.ID] {
			missing = append(missing, f.ID)
		}
	}
	if len(missing) > 0 {
		return efkerr.New("PLAN_RESPONSES_INCOMPLETE", "no response for blocker(s) "+strings.Join(missing, ", ")+"; add `- <id>: FIX|CONTEST <note>` before the first task")
	}
	return nil
}

// numberLines prefixes each line of text with "L<n>| " (1-based), the numbering blocker "line" uses.
func numberLines(text string) string {
	var sb strings.Builder
	for i, l := range planLines(text) {
		fmt.Fprintf(&sb, "L%d| %s\n", i+1, l)
	}
	return sb.String()
}

// planLines splits the review plan text into the lines numberLines numbers.
func planLines(text string) []string { return strings.Split(strings.TrimRight(text, "\n"), "\n") }

// reviewPlanText is the plan part of the review capsule (unnumbered); blocker lines and quotes refer to it.
func reviewPlanText(p plan.Plan) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "Review plan %s.\n\ntier: %s\n\n", p.ID, p.Tier)
	if len(p.Responses) > 0 {
		sb.WriteString("Responses to the previous review:\n")
		for _, r := range p.Responses {
			fmt.Fprintf(&sb, "- %s: %s %s\n", r.ID, r.Action, r.Note)
		}
		sb.WriteString("\n")
	}
	for _, t := range p.Tasks {
		title, rest, _ := strings.Cut(t.Description, "\n")
		fmt.Fprintf(&sb, "## %s: %s\n", t.ID, strings.TrimSpace(title))
		if deps := p.FullDeps(t); len(deps) > 0 {
			fmt.Fprintf(&sb, "depends_on: %s\n", strings.Join(deps, ", "))
		}
		if r := strings.TrimSpace(rest); r != "" {
			sb.WriteString(r + "\n")
		}
		sb.WriteString("\n")
	}
	return sb.String()
}

// reviewInstructions follows the plan text in the review capsule.
func reviewInstructions() string {
	var sb strings.Builder
	sb.WriteString("---\nReview this plan against the repository. Never change code. The plan above is shown with line numbers " +
		"(\"L12| ...\"); the \"L12| \" prefix is not part of the plan. Write review.json to your artifacts dir. Shape: " +
		"{\"verdict\":\"PASS\"|\"BLOCK\",\"findings\":[{\"id\":\"f1\",\"severity\":\"blocker\"|\"note\",\"line\":12,\"text\":\"...\"}]}. " +
		"Every finding needs a unique id and non-empty text. BLOCK needs at least one blocker; PASS may have none. " +
		"Every blocker needs \"line\": the number of the non-blank plan line the blocker is about; a blocker with a missing, " +
		"out-of-range or blank line is rejected. Notes need no line.\n")
	return sb.String()
}

// ReviewFile is review.json.
type ReviewFile struct {
	Verdict  string          `json:"verdict"`
	Findings []ReviewFinding `json:"findings"`
}

// ReviewFinding is one finding in review.json.
type ReviewFinding struct {
	ID       string `json:"id"`
	Severity string `json:"severity"`
	Text     string `json:"text"`
	// Line is the 1-based plan line (as numbered in the capsule) a blocker is about.
	Line *int `json:"line,omitempty"`
	// Quote is the older blocker anchor: text copied verbatim from the plan. Still accepted when Line is absent.
	Quote string `json:"quote,omitempty"`
}

// minQuoteLen is the shortest blocker quote accepted (after whitespace folding).
const minQuoteLen = 12

// lineTag matches the "L<n>| " prefixes a reviewer may copy from the numbered capsule into a quote.
var lineTag = regexp.MustCompile(`(?m)(^|\s)L\d+\| `)

// foldSpace collapses every whitespace run to one space and trims, so line wrapping and
// indentation in the reviewer's copy do not matter.
func foldSpace(s string) string { return strings.Join(strings.Fields(s), " ") }

// parseReview validates review.json and returns the review and its blocker count. Each blocker
// must anchor to the plan text it is about (planText is what the reviewer was given, unnumbered):
// a non-blank line number, or else a verbatim quote. A review of a plan the reviewer did not read
// is rejected instead of recorded.
func parseReview(raw []byte, planText string) (ReviewFile, int, error) {
	plan := foldSpace(planText)
	lines := planLines(planText)
	var r ReviewFile
	if err := json.Unmarshal(raw, &r); err != nil {
		return r, 0, fmt.Errorf("review.json: %v", err)
	}
	if r.Verdict != "PASS" && r.Verdict != "BLOCK" {
		return r, 0, fmt.Errorf("verdict %q must be PASS or BLOCK", r.Verdict)
	}
	seen := map[string]bool{}
	blockers := 0
	for i, f := range r.Findings {
		switch {
		case f.ID == "":
			return r, 0, fmt.Errorf("finding %d has no id", i)
		case seen[f.ID]:
			return r, 0, fmt.Errorf("duplicate finding id %q", f.ID)
		case f.Severity != "blocker" && f.Severity != "note":
			return r, 0, fmt.Errorf("finding %s: severity %q must be blocker or note", f.ID, f.Severity)
		case strings.TrimSpace(f.Text) == "":
			return r, 0, fmt.Errorf("finding %s has no text", f.ID)
		}
		seen[f.ID] = true
		if f.Severity == "blocker" && f.Line != nil {
			if n := *f.Line; n < 1 || n > len(lines) || strings.TrimSpace(lines[n-1]) == "" {
				return r, 0, fmt.Errorf("blocker %s: line %d is not a non-blank plan line (1-%d)", f.ID, n, len(lines))
			}
			blockers++
		} else if f.Severity == "blocker" {
			// Prefer the quote as written (the plan itself may contain "L5| "); else strip copied line tags.
			q := foldSpace(f.Quote)
			if !strings.Contains(plan, q) {
				q = foldSpace(lineTag.ReplaceAllString(f.Quote, " "))
			}
			if q == "" {
				return r, 0, fmt.Errorf("blocker %s: needs \"line\", the number of the plan line it is about", f.ID)
			}
			if utf8.RuneCountInString(q) < minQuoteLen {
				return r, 0, fmt.Errorf("blocker %s: quote must be at least %d characters copied from the plan", f.ID, minQuoteLen)
			}
			if !strings.Contains(plan, q) {
				return r, 0, fmt.Errorf("blocker %s: quote %q is not in the plan", f.ID, truncate(q, 80))
			}
			blockers++
		}
	}
	if r.Verdict == "BLOCK" && blockers == 0 {
		return r, 0, fmt.Errorf("BLOCK needs at least one blocker finding")
	}
	if r.Verdict == "PASS" && blockers > 0 {
		return r, 0, fmt.Errorf("PASS cannot carry blocker findings")
	}
	return r, blockers, nil
}

// cancelTask cancels a task with a reason code.
func cancelTask(e *cfgEnv, t *board.Task, code string) error {
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	return s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		cur := tx.Board.Tasks[t.TaskID]
		if cur == nil || !reviewTaskLive(cur) {
			return nil
		}
		if _, err := tx.Emit("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: cur.TaskID, RunID: cur.RunID, PlanID: cur.PlanID}, ErrorCode: code}); err != nil {
			return err
		}
		return blockDependents(tx, cur.TaskID)
	})
}

// ingestReview closes a submitted PLAN_REVIEW task: it validates review.json and, in one write,
// records plan_reviewed and verified_pass (plus plan_approved and the plan's tasks for a PASS on a
// human-added plan). A stale review (plan no longer the same draft) is cancelled, never retried.
func ingestReview(e *cfgEnv, t *board.Task) (map[string]any, error) {
	ctx := context.Background()
	_, applied, _, err := e.load(ctx)
	if err != nil || applied == nil {
		return nil, efkerr.New("CONFIG_NOT_APPLIED", "no applied config")
	}
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	b0, err := s.Board(ctx)
	if err != nil {
		return nil, err
	}
	pl0 := b0.Plans[t.PlanID]
	stale := func() (map[string]any, error) {
		if err := cancelTask(e, t, "PLAN_REVIEW_STALE"); err != nil {
			return nil, err
		}
		return map[string]any{"task_id": t.TaskID, "status": board.StatusCancelled, "error_code": "PLAN_REVIEW_STALE"}, nil
	}
	if pl0 == nil || pl0.Status != "draft" {
		return stale()
	}
	reviewedSHA := pl0.PlanSHA256
	raw, rerr := os.ReadFile(filepath.Join(filepath.Clean(e.dir), "artifacts", t.RunID, "review.json"))
	if rerr != nil {
		return failPlan(e, t, "PLAN_REVIEW_MISSING", "the plan reviewer wrote no review.json in its artifacts dir")
	}
	p0, perr := LoadPlan(b0, e.blobs(), t.PlanID)
	if perr != nil {
		return nil, perr
	}
	rv, blockers, verr := parseReview(raw, reviewPlanText(p0))
	if verr != nil {
		return failPlan(e, t, "PLAN_REVIEW_INVALID", verr.Error())
	}
	findings, _ := json.Marshal(rv.Findings)
	fsha, err := e.blobs().Put(findings)
	if err != nil {
		return nil, err
	}
	notes := len(rv.Findings) - blockers
	approved := false
	var ids []string
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		cur := tx.Board.Tasks[t.TaskID]
		pl := tx.Board.Plans[t.PlanID]
		if cur == nil || cur.Status != board.StatusSubmitted || cur.RunID != t.RunID ||
			pl == nil || pl.Status != "draft" || pl.PlanSHA256 != reviewedSHA {
			approved, ids = false, nil
			return errStaleReview
		}
		ref := eventlog.TaskRef{PlanID: t.PlanID}
		if _, err := tx.Emit("plan_reviewed", eventlog.PlanData{TaskRef: ref, PlanSHA256: reviewedSHA, ReviewVerdict: rv.Verdict,
			ReviewedSHA256: reviewedSHA, ReviewerModel: cur.Model, FindingsSHA256: fsha, NoteCount: notes, BlockerCount: blockers}); err != nil {
			return err
		}
		if _, err := tx.Emit("verified_pass", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: t.TaskID, RunID: t.RunID, PlanID: t.PlanID, Role: t.Role}}); err != nil {
			return err
		}
		if rv.Verdict != "PASS" || pl.Origin == "planner" {
			return nil
		}
		p, err := LoadPlan(tx.Board, e.blobs(), t.PlanID)
		if err != nil {
			return err
		}
		if err := validateDeps(tx.Board, p, applied); err != nil {
			return err
		}
		ref.Tier = p.Tier
		if _, err := tx.Emit("plan_approved", eventlog.PlanData{TaskRef: ref, PlanSHA256: reviewedSHA, ApprovedVia: "plan_review"}); err != nil {
			return err
		}
		approved = true
		for _, pt := range p.Tasks {
			r, ok := applied.Roles[pt.Role]
			if !ok {
				return efkerr.New("PLAN_INVALID", fmt.Sprintf("task %s: role %q is no longer in the applied config", pt.ID, pt.Role))
			}
			tid := t.PlanID + "." + pt.ID
			if tx.Board.Tasks[tid] != nil {
				return efkerr.New("PLAN_EXISTS", "task "+tid+" already exists")
			}
			if _, err := tx.Emit("task_queued", planTaskRef(p, pt, r.Stage)); err != nil {
				return err
			}
			ids = append(ids, tid)
		}
		return nil
	})
	if err == errStaleReview {
		return stale()
	}
	if err != nil {
		return nil, err
	}
	res := map[string]any{"task_id": t.TaskID, "status": board.StatusVerifiedPass, "plan_id": t.PlanID, "verdict": rv.Verdict,
		"blockers": blockers, "notes": notes}
	if approved {
		res["plan_status"], res["queued"] = "approved", ids
	} else {
		res["plan_status"] = "reviewed"
	}
	return res, nil
}

var errStaleReview = fmt.Errorf("stale plan review")

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}
