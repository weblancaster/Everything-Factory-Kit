// Package config loads, validates, classes and records the factory config (.factory/efk.yaml, v2).
package config

// Config is the v2 factory config. The schema (factory.v2.schema.json) is the source of truth
// for keys, defaults and classes; these types mirror it.
type Config struct {
	Name string `yaml:"name,omitempty" json:"name,omitempty"`
	// Mode is ModeCode or ModeFolder; "" (absent) is code. A safety key: read it from the applied
	// baseline (Folder), never from the file.
	Mode      string                    `yaml:"mode,omitempty" json:"mode,omitempty"`
	Packs     []string                  `yaml:"packs,omitempty" json:"packs,omitempty"`
	Roles     map[string]Role           `yaml:"roles,omitempty" json:"roles,omitempty"`
	Effects   map[string]EffectCfg      `yaml:"effects,omitempty" json:"effects,omitempty"`
	Approvals Approvals                 `yaml:"approvals,omitempty" json:"approvals,omitempty"`
	Policies  map[string]map[string]any `yaml:"policies,omitempty" json:"policies,omitempty"`
	Gates     Gates                     `yaml:"gates,omitempty" json:"gates,omitempty"`
	Release   Release                   `yaml:"release,omitempty" json:"release,omitempty"`
	SDLC      SDLC                      `yaml:"sdlc,omitempty" json:"sdlc,omitempty"`
	Retries   Retries                   `yaml:"retries,omitempty" json:"retries,omitempty"`
	Limits    Limits                    `yaml:"limits,omitempty" json:"limits,omitempty"`
	Tools     Tools                     `yaml:"tools,omitempty" json:"tools,omitempty"`
	Improve   Improve                   `yaml:"improve,omitempty" json:"improve,omitempty"`
	Paths     Paths                     `yaml:"paths,omitempty" json:"paths,omitempty"`
	Sandbox   Sandbox                   `yaml:"sandbox,omitempty" json:"sandbox,omitempty"`
	Worktree  Worktree                  `yaml:"worktree,omitempty" json:"worktree,omitempty"`
}

// Worktree controls how a new PRODUCE worktree is hydrated from the primary checkout. Every key is
// a safety key and code-mode only. Hydration is copy-only: nothing is ever symlinked in.
type Worktree struct {
	// CopyIgnored lists gitignored paths (files or directories, relative to the repo root, at most
	// MaxCopyIgnored entries) copied privately into each new worktree.
	CopyIgnored []string `yaml:"copy_ignored,omitempty" json:"copy_ignored,omitempty"`
	// AllowSecretCopies lists exact paths or directory prefixes under copy_ignored whose
	// secret-looking files may be copied anyway.
	AllowSecretCopies []string `yaml:"allow_secret_copies,omitempty" json:"allow_secret_copies,omitempty"`
	// Setup is a shell command run once in a new worktree after the copy, before the task is claimed.
	Setup string `yaml:"setup,omitempty" json:"setup,omitempty"`
}

// MaxCopyIgnored is the most worktree.copy_ignored entries one factory may list.
const MaxCopyIgnored = 100

// Set reports whether any worktree.* key is configured.
func (w Worktree) Set() bool {
	return len(w.CopyIgnored) > 0 || len(w.AllowSecretCopies) > 0 || w.Setup != ""
}

// Factory modes (top-level `mode`, chosen at `efk init`).
const (
	// ModeCode is a git repo: each task works on its own branch and ships as a pull request.
	ModeCode = "code"
	// ModeFolder is plain files and no git: each task writes into its own run folder under
	// outputs/, and EFK never runs git, pushes, opens a PR or merges.
	ModeFolder = "folder"
)

// Folder reports whether c is a folder factory. Pass the applied baseline: mode is a safety key,
// so an edit to efk.yaml changes nothing until `efk apply`.
func (c *Config) Folder() bool { return c != nil && c.Mode == ModeFolder }

// Sandbox controls how EFK runs worker and gate processes. A nil pointer is the schema default.
type Sandbox struct {
	MaskCredentials *bool `yaml:"mask_credentials,omitempty" json:"mask_credentials,omitempty"`
}

// MaskCredentials reports sandbox.mask_credentials (unset = false). Read it from the effective
// config: it is a safety key, so only `efk apply` changes it.
func (c *Config) MaskCredentials() bool {
	return c != nil && c.Sandbox.MaskCredentials != nil && *c.Sandbox.MaskCredentials
}

type Role struct {
	Stage    string   `yaml:"stage,omitempty" json:"stage,omitempty"`
	Checks   string   `yaml:"checks,omitempty" json:"checks,omitempty"`
	Model    string   `yaml:"model,omitempty" json:"model,omitempty"`
	Harness  string   `yaml:"harness,omitempty" json:"harness,omitempty"`
	Effort   string   `yaml:"effort,omitempty" json:"effort,omitempty"`
	Command  string   `yaml:"command,omitempty" json:"command,omitempty"`
	EnvAllow []string `yaml:"env_allow,omitempty" json:"env_allow,omitempty"`
	Skills   []string `yaml:"skills,omitempty" json:"skills,omitempty"`
	Tools    []string `yaml:"tools,omitempty" json:"tools,omitempty"`
}

type EffectCfg struct {
	Enabled    bool   `yaml:"enabled,omitempty" json:"enabled,omitempty"`
	Tier       string `yaml:"tier,omitempty" json:"tier,omitempty"`
	Autonomous bool   `yaml:"autonomous,omitempty" json:"autonomous,omitempty"`
	// SelfApprove is "true", "false" or "inherit"/"" (use Approvals.SelfApprove).
	SelfApprove string `yaml:"self_approve,omitempty" json:"self_approve,omitempty"`
}

// Approvals controls agent self-approval. Pointers distinguish unset (schema default) from false.
type Approvals struct {
	SelfApprove           SelfApprove `yaml:"self_approve,omitempty" json:"self_approve,omitempty"`
	JustificationMinChars int         `yaml:"justification_min_chars,omitempty" json:"justification_min_chars,omitempty"`
}

type SelfApprove struct {
	Reversible   *bool `yaml:"reversible,omitempty" json:"reversible,omitempty"`
	Irreversible *bool `yaml:"irreversible,omitempty" json:"irreversible,omitempty"`
	Financial    *bool `yaml:"financial,omitempty" json:"financial,omitempty"`
}

type Gates struct {
	Commands    map[string]string `yaml:"commands,omitempty" json:"commands,omitempty"`
	BaselineRed string            `yaml:"baseline_red,omitempty" json:"baseline_red,omitempty"`
	Cache       string            `yaml:"cache,omitempty" json:"cache,omitempty"`
	Fingerprint string            `yaml:"fingerprint,omitempty" json:"fingerprint,omitempty"`
}

type Release struct {
	ExitCodes map[string]string `yaml:"exit_codes,omitempty" json:"exit_codes,omitempty"`
}

type SDLC struct {
	Repos        []string `yaml:"repos,omitempty" json:"repos,omitempty"`
	BaseBranches []string `yaml:"base_branches,omitempty" json:"base_branches,omitempty"`
	// CheckFallbacks maps a required check to a check that satisfies it when it is not green
	// (e.g. ci -> local-ci when Actions cannot run). See sdlc.PRInfo.Verdict.
	CheckFallbacks map[string]string `yaml:"check_fallbacks,omitempty" json:"check_fallbacks,omitempty"`
	// SyncCheckout: after an EFK merge the daemon fast-forwards the factory checkout. nil means true.
	SyncCheckout *bool `yaml:"sync_checkout,omitempty" json:"sync_checkout,omitempty"`
}

type Retries struct {
	MaxAttempts int    `yaml:"max_attempts,omitempty" json:"max_attempts,omitempty"`
	Backoff     string `yaml:"backoff,omitempty" json:"backoff,omitempty"`
}

type Limits struct {
	MaxConcurrentGates int `yaml:"max_concurrent_gates,omitempty" json:"max_concurrent_gates,omitempty"`
	MinFreeDiskMB      int `yaml:"min_free_disk_mb,omitempty" json:"min_free_disk_mb,omitempty"`
	LockWaitMS         int `yaml:"lock_wait_ms,omitempty" json:"lock_wait_ms,omitempty"`
	MaxWorkers         int `yaml:"max_workers,omitempty" json:"max_workers,omitempty"`
	// DaemonMemoryMax is a size string (`^(\d+)([KMGT]?)$`, at least 256M) rendered as MemoryMax= in
	// the Linux systemd daemon unit; empty means unset.
	DaemonMemoryMax string `yaml:"daemon_memory_max,omitempty" json:"daemon_memory_max,omitempty"`
	// WorkerMemoryMax and GateMemoryMax are size strings (`^(\d+)([KMGT]?)$`, at least 256M): the
	// MemoryMax= of each worker run's and each gate command's own scope (Linux), or a soft RSS cap
	// (elsewhere). Empty means no cap.
	WorkerMemoryMax string `yaml:"worker_memory_max,omitempty" json:"worker_memory_max,omitempty"`
	GateMemoryMax   string `yaml:"gate_memory_max,omitempty" json:"gate_memory_max,omitempty"`
	// DaemonTasksMax is rendered as TasksMax= in the Linux systemd daemon unit; 0 means unset.
	DaemonTasksMax int `yaml:"daemon_tasks_max,omitempty" json:"daemon_tasks_max,omitempty"`
	// WorkerStallTimeout is a Go duration string (at least 1m): a streaming (NDJSON) harness worker
	// that writes nothing to stdout or stderr for this long is killed with WORKER_STALLED. Empty
	// disables the watchdog.
	WorkerStallTimeout string `yaml:"worker_stall_timeout,omitempty" json:"worker_stall_timeout,omitempty"`
}

type Tools struct {
	GH string `yaml:"gh,omitempty" json:"gh,omitempty"`
}

type Paths struct {
	Factories string `yaml:"factories,omitempty" json:"factories,omitempty"`
}

type Improve struct {
	AutoPromote *bool `yaml:"auto_promote,omitempty" json:"auto_promote,omitempty"`
	MinWins     int   `yaml:"min_wins,omitempty" json:"min_wins,omitempty"`
	ShadowTasks int   `yaml:"shadow_tasks,omitempty" json:"shadow_tasks,omitempty"`
}
