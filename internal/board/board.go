// Package board is the in-memory state folded from the event log. Reduce is the only place transitions live.
package board

import (
	"maps"
	"slices"
	"strings"
	"time"
)

const (
	StatusQueued       = "queued"
	StatusClaimed      = "claimed"
	StatusSubmitted    = "submitted"
	StatusVerifiedPass = "verified_pass"
	StatusVerifiedFail = "verified_fail"
	StatusReleased     = "released"
	StatusBlocked      = "blocked"
	StatusBlockedHuman = "blocked_human"
	StatusCancelled    = "cancelled"

	EffectProposed = "proposed"
	EffectDenied   = "denied"
	EffectApproved = "approved"
	EffectExecuted = "executed"
	EffectFailed   = "failed"

	// DefaultMaxAttempts applies when a verified_fail payload carries no max_attempts (v2 imports).
	DefaultMaxAttempts = 2
)

type Plan struct {
	PlanID     string `json:"plan_id"`
	Status     string `json:"status"`
	PlanSHA256 string `json:"plan_sha256,omitempty"`
	Autonomous bool   `json:"autonomous,omitempty"`
	// Origin is "planner" for a plan a planner task wrote; "" for a human-added plan.
	Origin string      `json:"origin,omitempty"`
	Review *PlanReview `json:"review,omitempty"`
	// Revision counts `plan_revised` edits: 0 (omitted) means the text as first added, 2 the first revision.
	Revision int `json:"revision,omitempty"`
	// PriorReview is the review of the previous revision; its blockers are what the current text answers.
	PriorReview *PlanReview `json:"prior_review,omitempty"`
	// RequestGrant is a legacy ask-time autonomy grant (an older efk's efk ask --autonomous),
	// folded for history only: nothing approves or auto-approves from it.
	RequestGrant *RequestGrant `json:"request_grant,omitempty"`
}

// RequestGrant is a recorded ask-time autonomy grant. From is the ask-<id> plan it came from
// ("" on that plan itself).
type RequestGrant struct {
	Ceiling        string `json:"ceiling"`
	ApprovalSHA256 string `json:"approval_sha256,omitempty"`
	ApprovedVia    string `json:"approved_via,omitempty"`
	GrantedBy      string `json:"granted_by,omitempty"`
	From           string `json:"from,omitempty"`
}

// PlanReview is the recorded outcome of a plan review (plan_reviewed).
type PlanReview struct {
	Verdict        string `json:"verdict,omitempty"`
	ReviewedSHA256 string `json:"reviewed_sha256,omitempty"`
	ReviewerModel  string `json:"reviewer_model,omitempty"`
	FindingsSHA256 string `json:"findings_sha256,omitempty"`
	NoteCount      int    `json:"note_count,omitempty"`
	BlockerCount   int    `json:"blocker_count,omitempty"`
}

type Task struct {
	TaskID    string `json:"task_id"`
	PlanID    string `json:"plan_id,omitempty"`
	LineageID string `json:"lineage_id,omitempty"`
	Role      string `json:"role,omitempty"`
	// Harness and Model are the harness and model recorded on the current run (set on claimed).
	Harness         string `json:"harness,omitempty"`
	Model           string `json:"model,omitempty"`
	Stage           string `json:"stage,omitempty"`
	Tier            string `json:"tier,omitempty"`
	Workspace       string `json:"workspace,omitempty"`
	Status          string `json:"status"`
	Attempt         int    `json:"attempt"`
	RunID           string `json:"run_id,omitempty"`
	ClaimedSeq      uint64 `json:"claimed_seq,omitempty"`
	ClaimedAtUnix   int64  `json:"claimed_at_unix,omitempty"`
	ContractSHA256  string `json:"contract_sha256,omitempty"`
	ArtifactsSHA256 string `json:"artifacts_sha256,omitempty"`
	// VerifiedSHA is the commit the gates passed on (verified_pass); release merges exactly this.
	VerifiedSHA string `json:"verified_sha,omitempty"`
	LastError   string `json:"last_error,omitempty"`
	// ConsumedReviewID is the highest PR change-request review id handed to a retry capsule
	// (PR_CHANGES_REQUESTED); release parks instead of re-handing the same one.
	ConsumedReviewID int64 `json:"consumed_review_id,omitempty"`
	// LastMessage is the human-readable detail of the last error_code (e.g. which PR conflicts).
	LastMessage string `json:"last_message,omitempty"`
	// NoResultCount counts NO_RESULT and WORKER_STALLED requeues/blocks since the task was last queued or unblocked;
	// settle retries a NO_RESULT (or WORKER_STALLED) automatically only while it is 0.
	NoResultCount int `json:"no_result_count,omitempty"`
	// WorkerTokenSHA256 identifies the current run's worker credential (set on claimed).
	WorkerTokenSHA256 string `json:"worker_token_sha256,omitempty"`
	// DependsOn lists full task ids (<plan>.<task>) that must be released before this task is claimed.
	DependsOn []string `json:"depends_on,omitempty"`
	// Workflow is the interview workflow id of the plan task (set on task_queued; empty for tasks of
	// no workflow). A folder factory files the task's run folder under outputs/<workflow>/.
	Workflow string `json:"workflow,omitempty"`
	// ReleasedBase is the branch the task merged into (set on effect_executed; empty for tasks
	// released before it was recorded).
	ReleasedBase string `json:"released_base,omitempty"`
	// Merge is the merge evidence recorded on the latest verified_pass (nil = none recorded).
	Merge *MergeEvidence `json:"merge,omitempty"`
	// AutoApprove is the human-set per-task self-approval switch (zero value = off).
	AutoApprove AutoApprove `json:"auto_approve,omitempty"`
	// AutoApproveCeiling mirrors AutoApprove.Ceiling for `efk board`; omitted when off.
	AutoApproveCeiling string `json:"auto_approve_ceiling,omitempty"`
	// AutoApproveSeq counts task_auto_approve_set events for this task; confirm tokens bind to it.
	AutoApproveSeq uint64 `json:"auto_approve_seq,omitempty"`
}

// Auto-approve ceilings, ordered reversible < irreversible < financial.
const (
	CeilingReversible   = "reversible"
	CeilingIrreversible = "irreversible"
	CeilingFinancial    = "financial"
)

// CeilingRank orders ceilings; ok is false for an unknown name. "" is reversible.
func CeilingRank(c string) (rank int, ok bool) {
	switch c {
	case "", CeilingReversible:
		return 0, true
	case CeilingIrreversible:
		return 1, true
	case CeilingFinancial:
		return 2, true
	}
	return 0, false
}

// AutoApprove is a task's auto-approve flag. SetBy is the human actor id; SetAt the event time.
type AutoApprove struct {
	Enabled bool      `json:"enabled"`
	Ceiling string    `json:"ceiling,omitempty"`
	SetBy   string    `json:"set_by,omitempty"`
	SetAt   time.Time `json:"set_at,omitzero"`
}

// MergeEvidence is the result of the read-only merge check run at gate pass.
type MergeEvidence struct {
	Base         string   `json:"base,omitempty"`
	Clean        *bool    `json:"clean,omitempty"`
	ChangedFiles []string `json:"changed_files,omitempty"`
	CheckedAt    string   `json:"checked_at,omitempty"`
}

type Effect struct {
	EffectID     string   `json:"effect_id"`
	Kind         string   `json:"kind"`
	TaskID       string   `json:"task_id,omitempty"`
	Status       string   `json:"status"`
	NeedsYes     bool     `json:"needs_yes,omitempty"`
	Attempting   bool     `json:"attempting,omitempty"`
	ParamsSHA256 string   `json:"params_sha256,omitempty"`
	Reasons      []string `json:"reasons,omitempty"`
	// Base is the branch a merge effect targets (from effect_proposed).
	Base string `json:"base,omitempty"`
	// RequiresHuman (from effect_proposed): the kind's floor demanded the yes, so only a human
	// approval clears it; the reducer refuses a self-approval.
	RequiresHuman bool `json:"requires_human,omitempty"`
	// Output is the run folder an output approval approved (from effect_proposed; folder
	// factories only), relative to the factory folder.
	Output string `json:"output,omitempty"`
	// Set by the yes: "tty" | "chat" (human) or "self" (agent, with its justification).
	ApprovedVia         string `json:"approved_via,omitempty"`
	ApprovedBy          string `json:"approved_by,omitempty"`
	Justification       string `json:"justification,omitempty"`
	JustificationSHA256 string `json:"justification_sha256,omitempty"`
	SelfApproveReason   string `json:"self_approve_reason,omitempty"`
}

type Loop struct {
	LoopID  string `json:"loop_id"`
	Running bool   `json:"running"`
}

type KitItem struct {
	ItemID   string   `json:"item_id"`
	Type     string   `json:"type,omitempty"`
	Stage    string   `json:"stage,omitempty"`
	Trust    string   `json:"trust,omitempty"`
	Source   string   `json:"source,omitempty"`
	Warnings []string `json:"warnings,omitempty"`
	Digest   string   `json:"digest,omitempty"`
}

type Candidate struct {
	CandidateID string  `json:"candidate_id"`
	TargetKind  string  `json:"target_kind,omitempty"`
	TargetID    string  `json:"target_id,omitempty"`
	Status      string  `json:"status"`
	Score       float64 `json:"score,omitempty"`
	// SpecSHA256 is the blob of the candidate (improve.Spec or question text).
	SpecSHA256 string `json:"spec_sha256,omitempty"`
	// PrevID is the candidate this one superseded on promotion; revert restores it.
	PrevID string `json:"prev_id,omitempty"`
	// Blind A/B tallies from shadow runs, and gate/result failures per side.
	Wins        int `json:"wins,omitempty"`
	Losses      int `json:"losses,omitempty"`
	Ties        int `json:"ties,omitempty"`
	FailsCand   int `json:"fails_candidate,omitempty"`
	FailsIncumb int `json:"fails_incumbent,omitempty"`
}

// Routine is a recurring plan template: schedule + zone + tasks (in a blob), approved once by a human.
// Status: draft | approved | paused. Seq is the seq of its latest routine event (approval tokens bind to it).
// CursorUnix is the scheduling cursor (approval / resume / skipped slot); LastDueUnix and LastPlanID
// change only on a fired schedule_fired, so they survive edits.
type Routine struct {
	RoutineID   string `json:"routine_id"`
	Status      string `json:"status"`
	SHA256      string `json:"sha256,omitempty"`
	Schedule    string `json:"schedule,omitempty"`
	Timezone    string `json:"timezone,omitempty"`
	Tier        string `json:"tier,omitempty"`
	TaskCount   int    `json:"task_count,omitempty"`
	Seq         uint64 `json:"seq"`
	CursorUnix  int64  `json:"cursor_unix,omitempty"`
	LastDueUnix int64  `json:"last_due_unix,omitempty"`
	LastPlanID  string `json:"last_plan_id,omitempty"`
	// SkipDueUnix is the latest slot answered by a skipped schedule_fired.
	SkipDueUnix    int64  `json:"skip_due_unix,omitempty"`
	LastSkipReason string `json:"last_skip_reason,omitempty"`
	// Precheck and PrecheckTimeout copy the routine file's (routine_added / routine_edited).
	Precheck        string `json:"precheck,omitempty"`
	PrecheckTimeout string `json:"precheck_timeout,omitempty"`
	// ConsecutivePrecheckFailures counts slots in a row skipped with PRECHECK_FAILED. It resets on
	// a fired slot, a clean precheck skip (exit 1), an edit and a pause.
	ConsecutivePrecheckFailures int `json:"consecutive_precheck_failures,omitempty"`
}

type Board struct {
	StateVersion uint64             `json:"state_version"`
	HeadSeq      uint64             `json:"head_seq"`
	HeadHash     string             `json:"head_hash"`
	Plans        map[string]*Plan   `json:"plans"`
	Tasks        map[string]*Task   `json:"tasks"`
	Effects      map[string]*Effect `json:"effects"`
	Loops        map[string]*Loop   `json:"loops"`
	Killswitch   bool               `json:"killswitch"`
	// KillswitchSeq is the seq of the last killswitch_engaged; approval tokens bind to it.
	KillswitchSeq uint64 `json:"killswitch_seq,omitempty"`
	// ConfigSHA256 is the blob of the last config_applied safety baseline ("" = never applied).
	ConfigSHA256 string `json:"config_sha256,omitempty"`
	// GitConfigSHA256 and PostMergeHookSHA256 are the last human-approved git_pinned digests of the
	// security-relevant git config and the post-merge hook ("" = never pinned / no hook).
	GitConfigSHA256     string                `json:"git_config_sha256,omitempty"`
	PostMergeHookSHA256 string                `json:"post_merge_hook_sha256,omitempty"`
	Kit                 map[string]*KitItem   `json:"kit"`
	Candidates          map[string]*Candidate `json:"candidates"`
	// Routines is omitted when the factory has none.
	Routines map[string]*Routine `json:"routines,omitempty"`
	OpIDs    map[string]uint64   `json:"op_ids"`
	// ImportEndSeq is the last seq written by `efk import-v2` (from the seq-1 imported_v2 anchor);
	// only events up to it may use the v2 legacy moves.
	ImportEndSeq uint64 `json:"import_end_seq,omitempty"`
	// UsageRuns holds the run ids that already have a run_usage event (a second one is refused).
	UsageRuns map[string]bool `json:"usage_runs,omitempty"`
	// HarnessVersions maps harness id → the version recorded on its latest `claimed` event that
	// carried one. Logs written before harness_version existed leave it empty.
	HarnessVersions map[string]string `json:"harness_versions,omitempty"`
	// HarnessCooldowns maps a cooldown key (CooldownKey) → the rate-limit cooldown a counted
	// harness_throttled event recorded. Entries stay after Until passes (the streak is kept until
	// a submit resets it); active means now < Until.
	HarnessCooldowns map[string]HarnessCooldown `json:"harness_cooldowns,omitempty"`
}

// HarnessCooldown is one harness/provider's rate-limit state. Consecutive counts counted throttles
// since the last submit; AtCap counts the consecutive counted throttles whose wait was clamped to
// the cap (a counted throttle below the cap resets it).
type HarnessCooldown struct {
	Until       time.Time `json:"until"`
	Consecutive int       `json:"consecutive"`
	AtCap       int       `json:"at_cap,omitempty"`
	Reason      string    `json:"reason,omitempty"`
}

// CooldownKey is the key of a role's rate-limit cooldown: the harness plus the model's provider
// prefix ("hermes/anthropic" for model "anthropic/claude-x"), or the bare harness when the model
// has no "provider/" prefix, so unrelated providers behind one harness never pause each other.
func CooldownKey(harness, model string) string {
	if i := strings.Index(model, "/"); i > 0 {
		return harness + "/" + model[:i]
	}
	return harness
}

// New returns an empty board with every map non-nil.
func New() Board {
	return Board{
		Plans: map[string]*Plan{}, Tasks: map[string]*Task{}, Effects: map[string]*Effect{},
		Loops: map[string]*Loop{}, Kit: map[string]*KitItem{}, Candidates: map[string]*Candidate{},
		OpIDs: map[string]uint64{},
	}
}

func cloneMap[T any](m map[string]*T, deep func(T) T) map[string]*T {
	out := make(map[string]*T, len(m))
	slab := make([]T, len(m)) // one allocation for all values
	i := 0
	for k, v := range m {
		slab[i] = deep(*v)
		out[k] = &slab[i]
		i++
	}
	return out
}

func same[T any](v T) T { return v }

// Clone deep-copies b (hand-written; values are plain structs).
func (b Board) Clone() Board {
	c := b
	c.Plans = cloneMap(b.Plans, same[Plan])
	c.Tasks = cloneMap(b.Tasks, func(t Task) Task {
		if t.DependsOn != nil {
			t.DependsOn = append([]string(nil), t.DependsOn...)
		}
		if t.Merge != nil {
			m := *t.Merge
			if m.Clean != nil {
				c := *m.Clean
				m.Clean = &c
			}
			m.ChangedFiles = slices.Clone(m.ChangedFiles)
			t.Merge = &m
		}
		return t
	})
	c.Effects = cloneMap(b.Effects, func(e Effect) Effect {
		if e.Reasons != nil {
			e.Reasons = append([]string(nil), e.Reasons...)
		}
		return e
	})
	c.Loops = cloneMap(b.Loops, same[Loop])
	c.Kit = cloneMap(b.Kit, func(k KitItem) KitItem {
		if k.Warnings != nil {
			k.Warnings = append([]string(nil), k.Warnings...)
		}
		return k
	})
	c.Candidates = cloneMap(b.Candidates, same[Candidate])
	c.Routines = nil
	if len(b.Routines) > 0 {
		c.Routines = cloneMap(b.Routines, same[Routine])
	}
	c.UsageRuns = maps.Clone(b.UsageRuns)
	c.HarnessVersions = maps.Clone(b.HarnessVersions)
	c.HarnessCooldowns = maps.Clone(b.HarnessCooldowns)
	c.OpIDs = maps.Clone(b.OpIDs)
	if c.OpIDs == nil {
		c.OpIDs = map[string]uint64{}
	}
	return c
}
