package eventlog

import (
	"encoding/json"
	"time"
)

// Payloads: every field omitempty; large text is stored as *_sha256 with the body in Blobs.

type TaskRef struct {
	PlanID    string `json:"plan_id,omitempty"`
	TaskID    string `json:"task_id,omitempty"`
	RunID     string `json:"run_id,omitempty"`
	LineageID string `json:"lineage_id,omitempty"`
	Role      string `json:"role,omitempty"`
	Stage     string `json:"stage,omitempty"`
	Tier      string `json:"tier,omitempty"`
	Status    string `json:"status,omitempty"`
	Workspace string `json:"workspace,omitempty"`
	Attempt   int    `json:"attempt,omitempty"`
	// DependsOn (task_queued) lists full task ids that must be released before the task is claimed.
	DependsOn []string `json:"depends_on,omitempty"`
	// Workflow (task_queued) is the interview workflow id of the plan task (absent for tasks of no
	// workflow, and in events written before it was recorded).
	Workflow string `json:"workflow,omitempty"`
}

// AutoApproveData is task_auto_approve_set: a human turns per-task agent self-approval on or off.
// Ceiling is reversible | irreversible | financial ("" = reversible).
type AutoApproveData struct {
	TaskRef
	Enabled bool   `json:"enabled"`
	Ceiling string `json:"ceiling,omitempty"`
	Approval
}

type EffectData struct {
	TaskRef
	EffectID     string          `json:"effect_id,omitempty"`
	Kind         string          `json:"kind,omitempty"`
	ParamsSHA256 string          `json:"params_sha256,omitempty"`
	Reasons      []string        `json:"reasons,omitempty"`
	Outcome      json.RawMessage `json:"outcome,omitempty"`
	NeedsYes     bool            `json:"needs_yes,omitempty"`
	Attempting   bool            `json:"attempting,omitempty"`
	// Base (effect_proposed of a merge) is the branch the PR targets: where the task will merge.
	Base string `json:"base,omitempty"`
	// RequiresHuman (effect_proposed) is set when the kind's applied floor (effects.<kind>.tier)
	// demands the yes: only a human approval satisfies it, never an agent's self-approval.
	RequiresHuman bool `json:"requires_human,omitempty"`
	// Basis (the attempting effect_approved of an execution with no recorded yes, approved_via
	// "policy") says why policy needed none: "tier" or "task_grant" (a human-set auto-approve).
	Basis string `json:"basis,omitempty"`
	// Output (effect_proposed and effect_executed of a folder factory's output approval) is the
	// approved run folder, relative to the factory folder: outputs/<workflow>/<run folder>.
	Output string `json:"output,omitempty"`
	Approval
}

type PlanData struct {
	TaskRef
	PlanSHA256     string `json:"plan_sha256,omitempty"`
	ApprovedVia    string `json:"approved_via,omitempty"`
	Quote          string `json:"quote,omitempty"`
	QuoteSHA256    string `json:"quote_sha256,omitempty"`
	Autonomous     bool   `json:"autonomous,omitempty"`
	Reason         string `json:"reason,omitempty"`
	ReviewVerdict  string `json:"review_verdict,omitempty"`
	ReviewedSHA256 string `json:"reviewed_sha256,omitempty"`
	ReviewerModel  string `json:"reviewer_model,omitempty"`
	NoteCount      int    `json:"note_count,omitempty"`
	FindingsSHA256 string `json:"findings_sha256,omitempty"`
	BlockerCount   int    `json:"blocker_count,omitempty"`
	Override       bool   `json:"override,omitempty"`
	// Grant (plan_added only) is a legacy ask-time autonomy grant written by an older efk's
	// `efk ask --autonomous --confirm`; folded for history, never written now.
	Grant *RequestGrant `json:"grant,omitempty"`
}

// RequestGrant is a legacy ask-time autonomy grant. Ceiling is reversible | irreversible | financial;
// ApprovalSHA256 is the sha256 of the approved token content; Approval is the human's proof.
type RequestGrant struct {
	Ceiling        string `json:"ceiling"`
	ApprovalSHA256 string `json:"approval_sha256,omitempty"`
	Approval
}

type RunData struct {
	TaskRef
	ContractSHA256  string `json:"contract_sha256,omitempty"`
	ArtifactsSHA256 string `json:"artifacts_sha256,omitempty"`
	Harness         string `json:"harness,omitempty"`
	Model           string `json:"model,omitempty"`
	// HarnessVersion is the first stdout line of `<harness> --version` probed at claim time
	// (`claimed` only; empty when the probe failed or the role runs a command).
	HarnessVersion string `json:"harness_version,omitempty"`
	// FeedbackSHA256 is the blob of the PR review comments a PR_CHANGES_REQUESTED verified_fail
	// hands to the retry capsule; ReviewID is the highest change-request review id it covers.
	FeedbackSHA256 string `json:"feedback_sha256,omitempty"`
	ReviewID       int64  `json:"review_id,omitempty"`
	GateStatus     string `json:"gate_status,omitempty"`
	// GateCached maps gate name → source run id for gates answered from the gate cache.
	GateCached   map[string]string `json:"gate_cached,omitempty"`
	ErrorCode    string            `json:"error_code,omitempty"`
	Message      string            `json:"message,omitempty"`
	DurationMS   int64             `json:"duration_ms,omitempty"`
	InputTokens  int64             `json:"input_tokens,omitempty"`
	OutputTokens int64             `json:"output_tokens,omitempty"`
	CostUSD      float64           `json:"cost_usd,omitempty"`
	// Config record (M4): set on `claimed`. ConfigSHA256 = blob of the effective config the run
	// used; AppliedSHA256 = the safety baseline in force; Overrides = "env:a.b=c" strings.
	ConfigSHA256  string   `json:"config_sha256,omitempty"`
	AppliedSHA256 string   `json:"applied_sha256,omitempty"`
	Overrides     []string `json:"overrides,omitempty"`
	// WorkerTokenSHA256 is the sha256 of the per-run EFK_WORKER_TOKEN (M4b); the token itself is never logged.
	WorkerTokenSHA256 string `json:"worker_token_sha256,omitempty"`
	// MaxAttempts is copied from the applied config on verified_fail so replay never depends on today's config (M4).
	MaxAttempts int `json:"max_attempts,omitempty"`
	// VerifiedSHA is the workspace commit the gates ran against (verified_pass, M5); release merges exactly this.
	VerifiedSHA string `json:"verified_sha,omitempty"`
	// Merge evidence (verified_pass only): computed once at gate pass against the local
	// origin/<MergeBase>. MergeClean nil = not checked; ChangedFiles = merge-base-relative diff.
	MergeBase      string   `json:"merge_base,omitempty"`
	MergeClean     *bool    `json:"merge_clean,omitempty"`
	ChangedFiles   []string `json:"changed_files,omitempty"`
	MergeCheckedAt string   `json:"merge_checked_at,omitempty"`
	// Gate receipt (verified_pass / verified_fail; the baseline's on a BASELINE_RED blocked):
	// GateLogSHA256 names the blob holding the last 1 MiB of that gate run's redacted output,
	// GateCodes is every gate's exit code, GateLogTruncated is true when output was dropped.
	GateLogSHA256    string         `json:"gate_log_sha256,omitempty"`
	GateCodes        map[string]int `json:"gate_codes,omitempty"`
	GateLogTruncated bool           `json:"gate_log_truncated,omitempty"`
	// Gate record (verified_pass): GateNames is every applied gate (sorted names only, never
	// the command text), GateSkipped is each gate that was not run → why ("baseline_red"),
	// GateMS is each gate's wall time in milliseconds for gates that ran (none when cached or skipped).
	GateNames   []string          `json:"gate_names,omitempty"`
	GateSkipped map[string]string `json:"gate_skipped,omitempty"`
	GateMS      map[string]int64  `json:"gate_ms,omitempty"`
}

// ThrottleData is the payload of harness_throttled: a worker run ended without a result.json
// and its log's tail matched a rate-limit or quota signature. Key is the cooldown key
// (harness, or harness/provider). Until, Counted and Capped are computed once by the writer from
// the board snapshot, so replay never depends on the clock: Counted false = the key was already
// cooling (a burst), which leaves the cooldown unchanged; Capped = the wait was clamped to the cap.
type ThrottleData struct {
	TaskRef
	Key     string    `json:"key"`
	Harness string    `json:"harness,omitempty"`
	Until   time.Time `json:"until"`
	Reason  string    `json:"reason,omitempty"`
	Counted bool      `json:"counted,omitempty"`
	Capped  bool      `json:"capped,omitempty"`
}

// UsageData is the payload of run_usage: one per run, written after the worker process exits.
// CostUSD nil (JSON null) = unpriced; a pointer to 0 = priced at zero. Only token counts, the
// resolved model, ids and validated tool/skill names are recorded, never prompt or file text.
type UsageData struct {
	TaskID           string   `json:"task_id"`
	RunID            string   `json:"run_id"`
	Role             string   `json:"role,omitempty"`
	Model            string   `json:"model"`
	ModelSource      string   `json:"model_source"` // usage | claimed | unknown
	InputTokens      int64    `json:"input_tokens,omitempty"`
	OutputTokens     int64    `json:"output_tokens,omitempty"`
	CacheReadTokens  int64    `json:"cache_read_tokens,omitempty"`
	CacheWriteTokens int64    `json:"cache_write_tokens,omitempty"`
	CostUSD          *float64 `json:"cost_usd"`
	PriceTable       string   `json:"price_table,omitempty"`
	UsageSource      string   `json:"usage_source"` // harness | result | none
	// Activity (Hermes runs, efk ≥ activity capture): tool calls by validated name, skills loaded
	// with skill_view, the record's source, and whether it is incomplete. Never arguments or text.
	Tools           map[string]int `json:"tools,omitempty"`
	Skills          []string       `json:"skills,omitempty"`
	ActivitySource  string         `json:"activity_source,omitempty"`
	ActivityPartial bool           `json:"activity_partial,omitempty"`
}

type KitData struct {
	ItemID string `json:"item_id,omitempty"`
	Type   string `json:"type,omitempty"`
	Stage  string `json:"stage,omitempty"`
	Trust  string `json:"trust,omitempty"`
	Source string `json:"source,omitempty"`
	// Warnings are the audit warnings the human accepted at install; Digest pins the vendored files.
	Warnings []string `json:"warnings,omitempty"`
	Digest   string   `json:"digest,omitempty"`
}

type CandidateData struct {
	CandidateID string  `json:"candidate_id,omitempty"`
	TargetKind  string  `json:"target_kind,omitempty"` // "agent"|"skill"|"strategy"|"question"
	TargetID    string  `json:"target_id,omitempty"`
	FromSHA256  string  `json:"from_sha256,omitempty"`
	ToSHA256    string  `json:"to_sha256,omitempty"`
	Metric      string  `json:"metric,omitempty"`
	Baseline    float64 `json:"baseline,omitempty"`
	Score       float64 `json:"score,omitempty"`
	N           int     `json:"n,omitempty"`
}

// KillswitchData carries the reason for killswitch_engaged / killswitch_released.
type KillswitchData struct {
	Reason string `json:"reason,omitempty"`
	Approval
}

// Approval is the proof carried by events that needed a yes (approve package).
// ApprovedVia "tty"/"chat"/"app" is a human yes; "self" is an agent approving its own effect with
// a written justification (allowed only where the applied config permits it); "policy" marks an
// execution that needed no yes (the attempting effect_approved, with EffectData.Basis).
type Approval struct {
	ApprovedVia string `json:"approved_via,omitempty"` // "chat" | "tty" | "app" | "self" | "policy"
	Quote       string `json:"quote,omitempty"`
	QuoteSHA256 string `json:"quote_sha256,omitempty"`
	Confirm     string `json:"confirm,omitempty"`
	// Caller audit for human approvals (not a credential; makes forgery visible later).
	PPID       int    `json:"ppid,omitempty"`
	ParentName string `json:"parent_name,omitempty"`
	TTYPath    string `json:"tty_path,omitempty"`
	// Self-approval: "agent:<run id>:<model>", the justification and its sha256.
	Actor               string `json:"actor,omitempty"`
	Justification       string `json:"justification,omitempty"`
	JustificationSHA256 string `json:"justification_sha256,omitempty"`
	// SelfApproveReason says which rule allowed a self-approval: "config" | "task_override".
	SelfApproveReason string `json:"self_approve_reason,omitempty"`
}

// ConfigData is the payload of config_applied / config_reloaded / config_reload_failed.
// ConfigSHA256 names the blob holding the canonical safety config.
type ConfigData struct {
	ConfigSHA256 string `json:"config_sha256,omitempty"`
	Changes      int    `json:"changes,omitempty"`
	Error        string `json:"error,omitempty"`
	Approval
}

// GitPinData is the payload of git_pinned: the sha256 of the security-relevant git config and of
// the post-merge hook (\"\" = no hook) a human approved with `efk git pin`.
type GitPinData struct {
	ConfigSHA256    string `json:"config_sha256"`
	PostMergeSHA256 string `json:"post_merge_sha256,omitempty"`
	Approval
}

// IntentData is the payload of intent_recorded / factory_compiled: the blob holding the intent
// (or compiled draft) and the packs it names.
type IntentData struct {
	IntentSHA256 string   `json:"intent_sha256,omitempty"`
	DraftSHA256  string   `json:"draft_sha256,omitempty"`
	Packs        []string `json:"packs,omitempty"`
	Source       string   `json:"source,omitempty"`
}

// RoutineData is the payload of routine_added / routine_edited / routine_approved / routine_paused /
// routine_resumed. RoutineSHA256 names the blob holding the routine file (schedule, zone, tier, tasks).
type RoutineData struct {
	RoutineID     string `json:"routine_id,omitempty"`
	RoutineSHA256 string `json:"routine_sha256,omitempty"`
	Schedule      string `json:"schedule,omitempty"`
	Timezone      string `json:"timezone,omitempty"`
	Tier          string `json:"tier,omitempty"`
	TaskCount     int    `json:"task_count,omitempty"`
	// Precheck and PrecheckTimeout are the routine's precheck command and timeout, so a pending
	// approval shows the exact command without reading the blob.
	Precheck        string `json:"precheck,omitempty"`
	PrecheckTimeout string `json:"precheck_timeout,omitempty"`
	Approval
}

// ScheduleData is the payload of schedule_fired for a routine: Result is "fired" or "skipped"
// (Reason says why); DueUnix is the cron slot (UTC unix seconds) the firing answers.
type ScheduleData struct {
	RoutineID string `json:"routine_id,omitempty"`
	DueUnix   int64  `json:"due_unix,omitempty"`
	PlanID    string `json:"plan_id,omitempty"`
	Result    string `json:"result,omitempty"`
	Reason    string `json:"reason,omitempty"`
	ErrorCode string `json:"error_code,omitempty"`
}
