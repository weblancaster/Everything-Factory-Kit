package board

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// Reduce returns b with e applied. b is never mutated. Illegal transitions return an error.
func Reduce(b Board, e eventlog.Event) (Board, error) {
	n := b.Clone()
	if err := Apply(&n, e); err != nil {
		return b, err
	}
	return n, nil
}

// Apply applies e to *b in place. On error *b is unchanged: every transition is checked
// before anything is written. Owners of a private board (the store) use it to avoid a
// full Clone per event.
func Apply(b *Board, e eventlog.Event) error {
	if !eventlog.IsKnown(e.Type) {
		return fmt.Errorf("seq %d: unknown event %q", e.Seq, e.Type)
	}
	if err := apply(b, e); err != nil {
		return fmt.Errorf("seq %d %s: %w", e.Seq, e.Type, err)
	}
	b.HeadSeq, b.HeadHash = e.Seq, e.Hash
	if !eventlog.NonMutating[e.Type] {
		b.StateVersion = e.Seq
	}
	if e.OpID != "" && e.Type != "conflict_rejected" {
		b.OpIDs[e.OpID] = e.Seq
	}
	return nil
}

func decode(e eventlog.Event, v any) error {
	if len(e.Data) == 0 {
		return nil
	}
	return json.Unmarshal(e.Data, v)
}

func apply(b *Board, e eventlog.Event) error {
	switch e.Type {
	case "task_queued", "task_cancelled", "claimed", "submitted", "checkpoint_passed",
		"verified_pass", "verified_fail", "requeued", "blocked", "blocked_human", "unblocked",
		"claim_expired", "result_invalid":
		var d eventlog.RunData
		if err := decode(e, &d); err != nil {
			return err
		}
		return applyTask(b, e, d)
	case "harness_throttled":
		var d eventlog.ThrottleData
		if err := decode(e, &d); err != nil {
			return err
		}
		return applyThrottle(b, d)
	case "task_auto_approve_set":
		var d eventlog.AutoApproveData
		if err := decode(e, &d); err != nil {
			return err
		}
		return applyAutoApprove(b, e, d)
	case "run_usage":
		var d eventlog.UsageData
		if err := decode(e, &d); err != nil {
			return err
		}
		if d.TaskID == "" || d.RunID == "" {
			return fmt.Errorf("run_usage needs task_id and run_id")
		}
		if b.Tasks[d.TaskID] == nil {
			return fmt.Errorf("run_usage: unknown task %q", d.TaskID)
		}
		if b.UsageRuns[d.RunID] {
			return fmt.Errorf("run_usage already recorded for run %q", d.RunID)
		}
		if b.UsageRuns == nil {
			b.UsageRuns = map[string]bool{}
		}
		b.UsageRuns[d.RunID] = true
		return nil
	case "effect_proposed", "effect_denied", "effect_approved", "effect_executed", "effect_failed":
		var d eventlog.EffectData
		if err := decode(e, &d); err != nil {
			return err
		}
		return applyEffect(b, e, d)
	case "plan_added", "plan_revised", "plan_reviewed", "plan_approved", "plan_rejected", "plan_autonomy_revoked":
		var d eventlog.PlanData
		if err := decode(e, &d); err != nil {
			return err
		}
		return applyPlan(b, e, d)
	case "kit_suggested", "kit_installed", "kit_removed", "kit_declined":
		var d eventlog.KitData
		if err := decode(e, &d); err != nil {
			return err
		}
		if d.ItemID == "" {
			return fmt.Errorf("missing item_id")
		}
		switch e.Type {
		case "kit_installed":
			b.Kit[d.ItemID] = &KitItem{ItemID: d.ItemID, Type: d.Type, Stage: d.Stage, Trust: d.Trust, Source: d.Source, Digest: d.Digest}
			if d.Warnings != nil {
				b.Kit[d.ItemID].Warnings = append([]string(nil), d.Warnings...)
			}
		case "kit_removed":
			delete(b.Kit, d.ItemID)
		}
		return nil
	case "candidate_proposed", "eval_recorded", "candidate_promoted", "candidate_rejected", "candidate_reverted":
		var d eventlog.CandidateData
		if err := decode(e, &d); err != nil {
			return err
		}
		return applyCandidate(b, e.Type, d)
	case "routine_added", "routine_edited", "routine_approved", "routine_paused", "routine_resumed":
		var d eventlog.RoutineData
		if err := decode(e, &d); err != nil {
			return err
		}
		return applyRoutine(b, e, d)
	case "schedule_fired":
		var d eventlog.ScheduleData
		if err := decode(e, &d); err != nil {
			return err
		}
		applyScheduleFired(b, d)
	case "killswitch_engaged":
		b.Killswitch, b.KillswitchSeq = true, e.Seq
	case "config_applied":
		var d eventlog.ConfigData
		if err := decode(e, &d); err != nil {
			return err
		}
		if d.ConfigSHA256 == "" {
			return fmt.Errorf("missing config_sha256")
		}
		b.ConfigSHA256 = d.ConfigSHA256
	case "git_pinned":
		var d eventlog.GitPinData
		if err := decode(e, &d); err != nil {
			return err
		}
		if d.ConfigSHA256 == "" {
			return fmt.Errorf("missing config_sha256")
		}
		b.GitConfigSHA256, b.PostMergeHookSHA256 = d.ConfigSHA256, d.PostMergeSHA256
	case "imported_v2":
		// Only a log that starts with the anchor is an import; a later imported_v2 unlocks nothing.
		var d struct {
			V3Events uint64 `json:"v3_events"`
		}
		if err := decode(e, &d); err != nil {
			return err
		}
		if e.Seq == 1 {
			b.ImportEndSeq = d.V3Events
		}
	case "killswitch_released":
		b.Killswitch = false
	}
	// Remaining events (intent/factory/config/lesson/schedule/loop/conflict/import/tamper) carry
	// records, not board state, in M2.
	return nil
}

var active = []string{StatusQueued, StatusClaimed, StatusSubmitted, StatusVerifiedFail, StatusBlocked, StatusBlockedHuman}

// from lists the legal source statuses and target status for each task event.
var taskMoves = map[string]struct {
	from []string
	to   string
}{
	"claimed":           {[]string{StatusQueued}, StatusClaimed},
	"submitted":         {[]string{StatusClaimed}, StatusSubmitted},
	"checkpoint_passed": {[]string{StatusSubmitted}, StatusSubmitted},
	"verified_pass":     {[]string{StatusSubmitted}, StatusVerifiedPass},
	"verified_fail":     {[]string{StatusSubmitted, StatusVerifiedPass}, StatusVerifiedFail},
	"requeued":          {[]string{StatusClaimed, StatusSubmitted, StatusVerifiedFail, StatusBlocked}, StatusQueued},
	"blocked":           {[]string{StatusQueued, StatusClaimed, StatusSubmitted, StatusVerifiedFail}, StatusBlocked},
	"blocked_human":     {[]string{StatusQueued, StatusClaimed, StatusSubmitted, StatusVerifiedPass, StatusVerifiedFail, StatusBlocked}, StatusBlockedHuman},
	"unblocked":         {[]string{StatusBlocked, StatusBlockedHuman}, StatusQueued},
	"claim_expired":     {[]string{StatusClaimed}, StatusQueued},
	"result_invalid":    {[]string{StatusClaimed, StatusSubmitted}, StatusQueued},
	"task_cancelled":    {append(slices.Clone(active), StatusVerifiedPass), StatusCancelled},
}

// prParkCodes are the only error codes that may move a live verified_pass task to blocked_human:
// release found the PR itself unmergeable (conflict, superseded by its base, closed, or merged outside EFK), or a dependent
// task's derived base is no longer usable (BASE_NOT_ALLOWED, DEPENDENCY_BASE_UNKNOWN,
// DEPENDENCY_BASE_MISMATCH).
var prParkCodes = []string{"PR_CONFLICT", "PR_SUPERSEDED", "PR_CLOSED", "PR_MERGED_OUTSIDE", "BASE_NOT_ALLOWED", "DEPENDENCY_BASE_UNKNOWN", "DEPENDENCY_BASE_MISMATCH", PRChangesPending}

// OutputRejected is the only error code that moves a verified_pass task to verified_fail: a human
// rejected a folder factory's held output (`efk reject output:<task>`). No efk wrote that move
// before it, so every older log replays unchanged.
const OutputRejected = "OUTPUT_REJECTED"

// PRChangesRequested also moves a verified_pass task to verified_fail: release found an eligible
// collaborator's open change request on the PR and handed its comments to the retry. Release emits
// it as the human actor (the daemon calls verbs in-process as the user), so the rule is human-only
// like OutputRejected; worker and system actors stay refused. Legacy logs lack this move and replay
// unchanged. PRChangesPending parks a task whose change request was already handed over.
const (
	PRChangesRequested = "PR_CHANGES_REQUESTED"
	PRChangesPending   = "PR_CHANGES_PENDING"
)

// QuestionCode is the error code of the blocked_human event a worker's result.json "question"
// records. The task waits for the human's `efk reply`; the next run is told the exchange. No efk
// wrote it before, so every older log replays unchanged.
const QuestionCode = "WORKER_QUESTION"

// OutputKind is the effect kind that records a human's approval of a folder factory's held output
// (`efk approve output:<task>`); no pack registers it. Whatever the proposal says, the reducer
// holds it to a human: only a human proposes it, for a task at verified_pass, needing a human yes;
// only a human approves it (never self, never an attempting marker) and records its execution,
// which releases the task. No efk wrote this kind before these rules.
const OutputKind = "output.approve"

// ImportActorID is the actor of events written by `efk import-v2`. Only those events may use
// legacyFrom: moves the v2 reducer allowed (it set status from the event) that live v3 refuses.
const ImportActorID = "import-v2"

var legacyFrom = map[string][]string{
	"requeued":      {StatusVerifiedPass},
	"blocked":       {StatusVerifiedPass},
	"blocked_human": {StatusVerifiedPass},
	"submitted":     {StatusVerifiedPass}, // v2 reverify
	"verified_pass": {StatusBlocked},      // v2 unblock restoring a passed task
}

// imported reports whether e may use the legacy moves: written by import-v2 AND within the
// event range the seq-1 anchor recorded. A later event claiming the import actor gets nothing.
func imported(b *Board, e eventlog.Event) bool {
	return e.Actor.Kind == "system" && e.Actor.ID == ImportActorID && e.Seq <= b.ImportEndSeq
}

func applyTask(b *Board, e eventlog.Event, d eventlog.RunData) error {
	id := d.TaskID
	if id == "" {
		return fmt.Errorf("missing task_id")
	}
	t := b.Tasks[id]
	if e.Type == "task_queued" {
		if t != nil && t.Status != StatusBlockedHuman && t.Status != StatusCancelled {
			return fmt.Errorf("task %s already %s", id, t.Status)
		}
		nt := &Task{TaskID: id, Status: StatusQueued, LineageID: id, Tier: "AUTO"}
		if t != nil {
			c := *t
			nt = &c
			// A plan review re-queued for a revised plan reviews new text: it gets its full attempts.
			if t.Status == StatusCancelled && t.Stage == "PLAN_REVIEW" && !imported(b, e) {
				nt.Attempt = 0
			}
			nt.Status, nt.LastError, nt.LastMessage, nt.NoResultCount = StatusQueued, "", "", 0
		}
		setIf(&nt.PlanID, d.PlanID)
		setIf(&nt.LineageID, d.LineageID)
		setIf(&nt.Role, d.Role)
		setIf(&nt.Stage, d.Stage)
		setIf(&nt.Tier, d.Tier)
		setIf(&nt.Workspace, d.Workspace)
		setIf(&nt.Workflow, d.Workflow)
		if d.DependsOn != nil {
			nt.DependsOn = append([]string(nil), d.DependsOn...)
		}
		b.Tasks[id] = nt
		return nil
	}
	if t == nil {
		return fmt.Errorf("unknown task %s", id)
	}
	mv, ok := taskMoves[e.Type]
	if !ok {
		return fmt.Errorf("no task move")
	}
	if !slices.Contains(mv.from, t.Status) && !(imported(b, e) && slices.Contains(legacyFrom[e.Type], t.Status)) {
		return fmt.Errorf("task %s: illegal from %s", id, t.Status)
	}
	if e.Type == "blocked_human" && t.Status == StatusVerifiedPass && !imported(b, e) && !slices.Contains(prParkCodes, d.ErrorCode) {
		return fmt.Errorf("task %s: illegal from %s without a PR park code (%s)", id, t.Status, strings.Join(prParkCodes, ", "))
	}
	if e.Type == "verified_fail" && t.Status == StatusVerifiedPass && ((d.ErrorCode != OutputRejected && d.ErrorCode != PRChangesRequested) || e.Actor.Kind != "human" || imported(b, e)) {
		return fmt.Errorf("task %s: illegal from %s: only a human's %s or %s fails a verified task (%s actor %q, code %q)", id, t.Status, OutputRejected, PRChangesRequested, e.Actor.Kind, e.Actor.ID, d.ErrorCode)
	}
	prev, prevStatus := t.LastError, t.Status
	t.Status = mv.to
	setIf(&t.RunID, d.RunID)
	setIf(&t.Role, d.Role)
	setIf(&t.Tier, d.Tier)
	if d.ErrorCode != "" {
		t.LastError, t.LastMessage = d.ErrorCode, d.Message
	}
	if (e.Type == "requeued" || e.Type == "blocked") && (d.ErrorCode == "NO_RESULT" || d.ErrorCode == "WORKER_STALLED") {
		t.NoResultCount++
	}
	// A rate-limited run failed nothing of the task's: undo the attempt its claim counted, so a
	// throttle never uses up retries.max_attempts (and, unlike NO_RESULT, never the one retry).
	if e.Type == "requeued" && d.ErrorCode == "HARNESS_THROTTLED" && t.Attempt > 0 {
		t.Attempt--
	}
	switch e.Type {
	case "claimed":
		if d.Attempt > 0 {
			t.Attempt = d.Attempt
		} else {
			t.Attempt++
		}
		t.ClaimedSeq, t.ClaimedAtUnix = e.Seq, e.TS.Unix()
		t.ContractSHA256, t.LastError, t.LastMessage = d.ContractSHA256, "", ""
		t.WorkerTokenSHA256, t.Model, t.Harness = d.WorkerTokenSHA256, d.Model, d.Harness
		setIf(&t.Workspace, d.Workspace) // the run's worktree: verify/release act there
		if d.Harness != "" && d.HarnessVersion != "" {
			if b.HarnessVersions == nil {
				b.HarnessVersions = map[string]string{}
			}
			b.HarnessVersions[d.Harness] = d.HarnessVersion
		}
	case "submitted":
		t.ArtifactsSHA256, t.VerifiedSHA, t.Merge = d.ArtifactsSHA256, "", nil
		// A run that got a result through is proof the provider answers: end its throttle streak.
		if k := CooldownKey(t.Harness, t.Model); t.Harness != "" {
			if cd, ok := b.HarnessCooldowns[k]; ok && (cd.Consecutive != 0 || cd.AtCap != 0) {
				cd.Consecutive, cd.AtCap = 0, 0
				b.HarnessCooldowns[k] = cd
			}
		}
	case "verified_pass":
		t.VerifiedSHA, t.Merge = d.VerifiedSHA, mergeOf(d)
	case "verified_fail":
		if prevStatus == StatusVerifiedPass {
			t.VerifiedSHA, t.Merge = "", nil // a rejected output is no longer verified
			if d.ErrorCode == PRChangesRequested {
				t.ConsumedReviewID = max(t.ConsumedReviewID, d.ReviewID)
			}
		}
		limit := d.MaxAttempts
		if limit <= 0 {
			limit = DefaultMaxAttempts
		}
		if t.Attempt >= limit {
			t.Status = StatusBlockedHuman
		}
	case "unblocked":
		// A reopened PR keeps its head: back to verified_pass (its merge effect is reused). A
		// conflict fix changes the head, so that and every other block re-verifies from queued.
		if prevStatus == StatusBlockedHuman && prev == "PR_CLOSED" && t.VerifiedSHA != "" {
			t.Status = StatusVerifiedPass
		}
		// A run that stopped to ask the human (WORKER_QUESTION) failed nothing: the run after the
		// answer keeps its attempt number, so a question never uses up retries.max_attempts.
		if prevStatus == StatusBlockedHuman && prev == QuestionCode && t.Attempt > 0 {
			t.Attempt--
		}
		// Likewise a task parked for a rate limit: the run that parked it did not use an attempt.
		if prevStatus == StatusBlockedHuman && prev == "HARNESS_THROTTLED" && t.Attempt > 0 {
			t.Attempt--
		}
		t.LastError, t.LastMessage, t.NoResultCount = "", "", 0
	}
	return nil
}

// applyThrottle records a harness_throttled event. Only a counted one touches the cooldown: an
// uncounted one was seen while the key was already cooling (a burst), so it changes nothing.
func applyThrottle(b *Board, d eventlog.ThrottleData) error {
	if d.Key == "" {
		return fmt.Errorf("harness_throttled needs a key")
	}
	if !d.Counted {
		return nil
	}
	if b.HarnessCooldowns == nil {
		b.HarnessCooldowns = map[string]HarnessCooldown{}
	}
	cd := b.HarnessCooldowns[d.Key]
	cd.Until, cd.Reason = d.Until, d.Reason
	cd.Consecutive++
	if d.Capped {
		cd.AtCap++
	} else {
		cd.AtCap = 0
	}
	b.HarnessCooldowns[d.Key] = cd
	return nil
}

// applyAutoApprove records the per-task auto-approve flag. Human actors only; a released or
// cancelled task is closed to changes (reading its flag stays allowed).
func applyAutoApprove(b *Board, e eventlog.Event, d eventlog.AutoApproveData) error {
	if e.Actor.Kind != "human" {
		return efkerr.New("AUTO_APPROVE_HUMAN_ONLY", fmt.Sprintf("task_auto_approve_set from %s actor %q", e.Actor.Kind, e.Actor.ID))
	}
	if d.TaskID == "" {
		return fmt.Errorf("missing task_id")
	}
	t := b.Tasks[d.TaskID]
	if t == nil {
		return fmt.Errorf("unknown task %s", d.TaskID)
	}
	if t.Status == StatusReleased || t.Status == StatusCancelled {
		return efkerr.New("TASK_CLOSED", fmt.Sprintf("task %s is %s", d.TaskID, t.Status))
	}
	if _, ok := CeilingRank(d.Ceiling); !ok {
		return fmt.Errorf("unknown auto-approve ceiling %q", d.Ceiling)
	}
	ceiling := d.Ceiling
	if ceiling == "" {
		ceiling = CeilingReversible
	}
	t.AutoApprove = AutoApprove{Enabled: d.Enabled, Ceiling: ceiling, SetBy: e.Actor.ID, SetAt: e.TS}
	t.AutoApproveCeiling = ""
	if d.Enabled {
		t.AutoApproveCeiling = ceiling
	}
	t.AutoApproveSeq++
	return nil
}

func applyEffect(b *Board, e eventlog.Event, d eventlog.EffectData) error {
	id := d.EffectID
	if id == "" {
		return fmt.Errorf("missing effect_id")
	}
	ef := b.Effects[id]
	if e.Type == "effect_proposed" {
		if ef != nil {
			return fmt.Errorf("effect %s already %s", id, ef.Status)
		}
		if d.Kind == OutputKind {
			if e.Actor.Kind != "human" || !d.NeedsYes || !d.RequiresHuman {
				return fmt.Errorf("effect %s: an output approval is proposed only by a human, needing a human yes (%s actor %q)", id, e.Actor.Kind, e.Actor.ID)
			}
			if t := b.Tasks[d.TaskID]; t == nil || t.Status != StatusVerifiedPass {
				return fmt.Errorf("effect %s: task %q holds no verified output", id, d.TaskID)
			}
		}
		b.Effects[id] = &Effect{EffectID: id, Kind: d.Kind, TaskID: d.TaskID, Status: EffectProposed,
			NeedsYes: d.NeedsYes, ParamsSHA256: d.ParamsSHA256, Reasons: d.Reasons, Base: d.Base, RequiresHuman: d.RequiresHuman, Output: d.Output}
		return nil
	}
	if ef == nil {
		return fmt.Errorf("unknown effect %s", id)
	}
	if ef.Kind == OutputKind && e.Type != "effect_denied" && (e.Actor.Kind != "human" || d.Attempting || d.ApprovedVia == "self") {
		return fmt.Errorf("effect %s: only a human approves an output and records its release (%s actor %q, via %q)", id, e.Actor.Kind, e.Actor.ID, d.ApprovedVia)
	}
	if ef.Kind == OutputKind && d.TaskID != "" && d.TaskID != ef.TaskID {
		return fmt.Errorf("effect %s approves the output of task %q, not of task %q", id, ef.TaskID, d.TaskID)
	}
	switch e.Type {
	case "effect_denied":
		if ef.Status != EffectProposed && ef.Status != EffectApproved {
			return fmt.Errorf("effect %s: illegal from %s", id, ef.Status)
		}
		ef.Status, ef.Attempting, ef.Reasons = EffectDenied, false, d.Reasons
	case "effect_approved":
		// A yes (non-attempting approval) comes from a human, or from an agent only as an
		// explicit self-approval (ApprovedVia=self). Whether self-approval is permitted is
		// checked by the approve path against the applied config. The attempting marker is
		// written by the executing process for any actor.
		if !d.Attempting {
			self := d.ApprovedVia == "self"
			switch {
			case e.Actor.Kind == "human" && !self:
			case e.Actor.Kind == "agent" && self:
			default:
				return fmt.Errorf("effect %s: approval via %q from %s actor", id, d.ApprovedVia, e.Actor.Kind)
			}
			// A yes the kind's floor demanded is a human yes (recorded at proposal).
			if self && ef.RequiresHuman {
				return fmt.Errorf("effect %s: human approval required", id)
			}
		}
		switch {
		case ef.Status == EffectProposed && !d.Attempting:
		case ef.Status == EffectProposed && !ef.NeedsYes:
		case ef.Status == EffectApproved && d.Attempting:
		default:
			return fmt.Errorf("effect %s: illegal from %s", id, ef.Status)
		}
		ef.Status = EffectApproved
		if !d.Attempting {
			ef.ApprovedVia, ef.ApprovedBy = d.ApprovedVia, e.Actor.ID
			ef.Justification, ef.JustificationSHA256 = d.Justification, d.JustificationSHA256
			ef.SelfApproveReason = d.SelfApproveReason
		}
		ef.Attempting = ef.Attempting || d.Attempting
	case "effect_executed", "effect_failed":
		if ef.Status != EffectApproved && (ef.Status != EffectProposed || ef.NeedsYes) {
			return fmt.Errorf("effect %s: illegal from %s", id, ef.Status)
		}
		ef.Status, ef.Attempting = EffectExecuted, false
		if e.Type == "effect_failed" {
			ef.Status = EffectFailed
		}
		taskID := d.TaskID
		if taskID == "" {
			taskID = ef.TaskID
		}
		if t := b.Tasks[taskID]; e.Type == "effect_executed" && t != nil && t.Status == StatusVerifiedPass {
			t.Status = StatusReleased
			t.ReleasedBase = ef.Base
		}
	}
	return nil
}

func applyPlan(b *Board, e eventlog.Event, d eventlog.PlanData) error {
	typ := e.Type
	id := d.PlanID
	if id == "" {
		return fmt.Errorf("missing plan_id")
	}
	p := b.Plans[id]
	if typ == "plan_added" {
		np := &Plan{PlanID: id, Status: "draft", PlanSHA256: d.PlanSHA256}
		if !imported(b, e) && strings.HasPrefix(d.Reason, "planner:") {
			np.Origin = "planner"
		}
		if p != nil && p.Status == "approved" && !imported(b, e) {
			return fmt.Errorf("plan %s already approved", id)
		}
		if d.Grant != nil {
			g, err := acceptGrant(b, e, id, d)
			if err != nil {
				return err
			}
			np.RequestGrant = g
		}
		b.Plans[id] = np
		return nil
	}
	if p == nil {
		return fmt.Errorf("unknown plan %s", id)
	}
	imp := imported(b, e)
	switch typ {
	case "plan_revised":
		if p.Status != "draft" && p.Status != "reviewed" {
			return fmt.Errorf("plan %s is %s; revision needs draft or reviewed", id, p.Status)
		}
		if p.Review != nil {
			p.PriorReview = p.Review
		}
		if p.Revision == 0 {
			p.Revision = 1
		}
		p.Revision++
		p.Status, p.PlanSHA256, p.Review = "draft", d.PlanSHA256, nil
	case "plan_reviewed":
		if p.Status != "draft" && !imp {
			return fmt.Errorf("plan %s is %s; review needs draft", id, p.Status)
		}
		p.Status = "reviewed"
		p.Review = &PlanReview{Verdict: d.ReviewVerdict, ReviewedSHA256: d.ReviewedSHA256, ReviewerModel: d.ReviewerModel,
			FindingsSHA256: d.FindingsSHA256, NoteCount: d.NoteCount, BlockerCount: d.BlockerCount}
	case "plan_approved", "plan_rejected":
		if p.Status != "draft" && p.Status != "reviewed" && !imp {
			return fmt.Errorf("plan %s is %s; %s needs draft or reviewed", id, p.Status, typ)
		}
		if typ == "plan_approved" {
			// Only a human approves a plan the planner wrote for a request. An older efk wrote review
			// approvals of such plans only when they carried a request grant, so replay is unaffected.
			if d.ApprovedVia == "plan_review" && p.Origin == "planner" && p.RequestGrant == nil && !imp {
				return efkerr.New("PLAN_APPROVAL_HUMAN_ONLY", fmt.Sprintf("plan %s was written for a request; only a human approves it", id))
			}
			p.Status, p.Autonomous = "approved", d.Autonomous
		} else {
			p.Status = "rejected"
		}
	case "plan_autonomy_revoked":
		p.Autonomous, p.RequestGrant = false, nil
	}
	return nil
}

// acceptGrant validates a plan_added grant. Only two shapes are accepted, never from an import:
// a human records it on an ask-<id> plan with an approval proof, or a planner ingest copies it
// from the planner task's own ask-<id> plan to plan <id> (the copy is taken from the board, not
// the payload).
// Grants are written only by an older efk; nothing reads them for decisions.
func acceptGrant(b *Board, e eventlog.Event, id string, d eventlog.PlanData) (*RequestGrant, error) {
	bad := func(msg string) (*RequestGrant, error) {
		return nil, efkerr.New("GRANT_INVALID", fmt.Sprintf("plan %s: %s", id, msg))
	}
	if imported(b, e) || e.Actor.Kind != "human" {
		return bad(fmt.Sprintf("grant from %s actor %q", e.Actor.Kind, e.Actor.ID))
	}
	if tid, ok := strings.CutPrefix(d.Reason, "planner:"); ok {
		t := b.Tasks[tid]
		if t == nil || !strings.HasPrefix(t.PlanID, "ask-") || b.Plans[t.PlanID] == nil || b.Plans[t.PlanID].RequestGrant == nil {
			return bad("no granted ask plan behind planner task " + tid)
		}
		if strings.TrimPrefix(t.PlanID, "ask-") != id {
			return bad("produced plan id does not match " + t.PlanID)
		}
		g := *b.Plans[t.PlanID].RequestGrant
		g.From = t.PlanID
		return &g, nil
	}
	if !strings.HasPrefix(id, "ask-") || d.Reason != "" {
		return bad("a grant is recorded only on an ask- plan")
	}
	if _, ok := CeilingRank(d.Grant.Ceiling); !ok || d.Grant.Ceiling == "" {
		return bad(fmt.Sprintf("unknown ceiling %q", d.Grant.Ceiling))
	}
	if d.Grant.ApprovedVia == "" || d.Grant.ApprovedVia == "self" || d.Grant.Confirm == "" || d.Grant.ApprovalSHA256 == "" {
		return bad("grant has no human approval proof")
	}
	return &RequestGrant{Ceiling: d.Grant.Ceiling, ApprovalSHA256: d.Grant.ApprovalSHA256, ApprovedVia: d.Grant.ApprovedVia, GrantedBy: e.Actor.ID}, nil
}

func applyCandidate(b *Board, typ string, d eventlog.CandidateData) error {
	id := d.CandidateID
	if id == "" {
		return fmt.Errorf("missing candidate_id")
	}
	c := b.Candidates[id]
	if typ == "candidate_proposed" {
		if c != nil {
			return fmt.Errorf("candidate %s exists", id)
		}
		b.Candidates[id] = &Candidate{CandidateID: id, TargetKind: d.TargetKind, TargetID: d.TargetID, Status: "proposed", SpecSHA256: d.ToSHA256}
		return nil
	}
	if c == nil {
		if typ == "eval_recorded" {
			return nil
		}
		return fmt.Errorf("unknown candidate %s", id)
	}
	switch typ {
	case "eval_recorded":
		c.Score = d.Score
		switch {
		case strings.HasPrefix(d.Metric, "ab:") && d.Score == 1:
			c.Wins++
		case strings.HasPrefix(d.Metric, "ab:") && d.Score == 0:
			c.Losses++
		case strings.HasPrefix(d.Metric, "ab:"):
			c.Ties++
		case strings.HasPrefix(d.Metric, "fail:"):
			c.FailsCand += int(d.Score)
			c.FailsIncumb += int(d.Baseline)
		}
	case "candidate_promoted":
		// One live candidate per target: the one it replaces is superseded (revert restores it).
		for oid, o := range b.Candidates {
			if oid != id && o.Status == "promoted" && o.TargetKind == c.TargetKind && o.TargetID == c.TargetID {
				o.Status, c.PrevID = "superseded", oid
			}
		}
		c.Status = "promoted"
	case "candidate_reverted":
		if c.Status != "promoted" {
			return fmt.Errorf("candidate %s is %s, not promoted", id, c.Status)
		}
		c.Status = "reverted"
		if p := b.Candidates[c.PrevID]; p != nil && p.Status == "superseded" {
			p.Status = "promoted"
		}
	case "candidate_rejected":
		c.Status = "rejected"
	}
	return nil
}

func setIf(dst *string, v string) {
	if v != "" {
		*dst = v
	}
}

func applyRoutine(b *Board, e eventlog.Event, d eventlog.RoutineData) error {
	id := d.RoutineID
	if id == "" {
		return fmt.Errorf("missing routine_id")
	}
	r := b.Routines[id]
	if e.Type == "routine_added" {
		if r != nil {
			return fmt.Errorf("routine %s exists", id)
		}
		if b.Routines == nil {
			b.Routines = map[string]*Routine{}
		}
		b.Routines[id] = &Routine{RoutineID: id, Status: "draft", SHA256: d.RoutineSHA256, Schedule: d.Schedule,
			Timezone: d.Timezone, Tier: d.Tier, TaskCount: d.TaskCount, Seq: e.Seq,
			Precheck: d.Precheck, PrecheckTimeout: d.PrecheckTimeout}
		return nil
	}
	if r == nil {
		return fmt.Errorf("unknown routine %s", id)
	}
	switch e.Type {
	case "routine_edited":
		r.Status, r.SHA256, r.Schedule, r.Timezone, r.Tier, r.TaskCount = "draft", d.RoutineSHA256, d.Schedule, d.Timezone, d.Tier, d.TaskCount
		r.Precheck, r.PrecheckTimeout, r.ConsecutivePrecheckFailures = d.Precheck, d.PrecheckTimeout, 0
	case "routine_approved":
		if r.Status != "draft" {
			return fmt.Errorf("routine %s is %s; approval needs draft", id, r.Status)
		}
		r.Status, r.CursorUnix = "approved", e.TS.Unix()
	case "routine_paused":
		if r.Status != "approved" {
			return fmt.Errorf("routine %s is %s; pause needs approved", id, r.Status)
		}
		r.Status, r.ConsecutivePrecheckFailures = "paused", 0
	case "routine_resumed":
		if r.Status != "paused" {
			return fmt.Errorf("routine %s is %s; resume needs paused", id, r.Status)
		}
		r.Status, r.CursorUnix = "approved", e.TS.Unix()
	}
	r.Seq = e.Seq
	return nil
}

// applyScheduleFired folds a routine firing. A fired slot moves LastDueUnix and LastPlanID; a
// skipped slot only advances the cursor so it is not retried. Records without a known routine
// carry no board state.
func applyScheduleFired(b *Board, d eventlog.ScheduleData) {
	r := b.Routines[d.RoutineID]
	if r == nil {
		return
	}
	r.CursorUnix = max(r.CursorUnix, d.DueUnix)
	switch d.Result {
	case "fired":
		r.LastDueUnix, r.LastPlanID, r.LastSkipReason = d.DueUnix, d.PlanID, ""
		r.ConsecutivePrecheckFailures = 0
	case "skipped":
		r.SkipDueUnix, r.LastSkipReason = max(r.SkipDueUnix, d.DueUnix), d.Reason
		// Only a precheck outcome moves the streak: a failed precheck extends it, a clean skip
		// (exit 1) ends it; every other skip (previous run active, PLAN_EXISTS, ...) leaves it.
		if d.Reason == "precheck" {
			if d.ErrorCode == "PRECHECK_FAILED" {
				r.ConsecutivePrecheckFailures++
			} else if d.ErrorCode == "" {
				r.ConsecutivePrecheckFailures = 0
			}
		}
	}
}

// mergeOf copies verified_pass merge evidence onto the task; nil when the event carries none.
func mergeOf(d eventlog.RunData) *MergeEvidence {
	if d.MergeBase == "" && d.MergeClean == nil && len(d.ChangedFiles) == 0 && d.MergeCheckedAt == "" {
		return nil
	}
	m := &MergeEvidence{Base: d.MergeBase, ChangedFiles: slices.Clone(d.ChangedFiles), CheckedAt: d.MergeCheckedAt}
	if d.MergeClean != nil {
		c := *d.MergeClean
		m.Clean = &c
	}
	return m
}
