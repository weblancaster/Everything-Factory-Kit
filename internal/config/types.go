// Package config loads, validates, classes and records the factory config (.factory/efk.yaml, v2).
package config

// Config is the v2 factory config. The schema (factory.v2.schema.json) is the source of truth
// for keys, defaults and classes; these types mirror it.
type Config struct {
	Name      string                    `yaml:"name,omitempty" json:"name,omitempty"`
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
}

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
