package overview

import (
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/procstat"
)

// ResourcesFresh is how old a daemon sample may be before its live values read as null.
const ResourcesFresh = 15 * time.Second

// Resources is daemon.resources: what the factory's daemon and its descendants use, as last
// sampled by the daemon (locks/daemon.resources.json). Overview only reads the file.
type Resources struct {
	SampledAt *string `json:"sampled_at"`
	// CPUPct is the share of the whole machine (all cores = 100), one decimal. CPUPct, MemBytes and
	// Processes are null when the sample is older than ResourcesFresh or the daemon has fewer than
	// two samples.
	CPUPct    *float64 `json:"cpu_pct"`
	MemBytes  *int64   `json:"mem_bytes"`
	Processes *int     `json:"processes"`
	// WorkspacesBytes is the apparent size of <repo>/.worktrees from the daemon's last walk, any
	// age; null for folder factories, an absent directory, or no sample.
	WorkspacesBytes     *int64  `json:"workspaces_bytes"`
	WorkspacesSampledAt *string `json:"workspaces_sampled_at"`
}

// ResourcesFrom applies the freshness rule to a sample file (nil = never sampled).
func ResourcesFrom(f *procstat.File, now time.Time, folder bool) *Resources {
	r := &Resources{}
	if f == nil {
		return r
	}
	at := f.SampledAt.UTC().Format(time.RFC3339)
	r.SampledAt = &at
	if now.Sub(f.SampledAt) <= ResourcesFresh {
		r.CPUPct, r.MemBytes, r.Processes = f.CPUPct, f.MemBytes, f.Processes
	}
	if !folder && f.WorkspacesBytes != nil && f.WorkspacesSampledAt != nil {
		ws := f.WorkspacesSampledAt.UTC().Format(time.RFC3339)
		r.WorkspacesBytes, r.WorkspacesSampledAt = f.WorkspacesBytes, &ws
	}
	return r
}
