package cli

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/procstat"
)

// Resource sampling (test seams): a sample every resourceEvery, a workspace walk at most every
// resourceWalkEvery, from the platform source.
var (
	resourceEvery     = 5 * time.Second
	resourceWalkEvery = 60 * time.Second
	newResourceSource = procstat.NewSource
)

// startResources samples this daemon's process tree beside the loop and writes
// locks/daemon.resources.json (read by `efk overview`). The daemon publishes no pid, so it is the
// only process that can measure itself. The returned func stops the sampler and waits for it.
func startResources(ctx context.Context, e *cfgEnv) func() {
	unit, slice := "", ""
	if sp, err := serviceFor(e.dir, repoRoot(e.dir)); err == nil && serviceOS == "linux" {
		unit, slice = sp.Label+".service", sliceFor(sp.Label)
	}
	src := newResourceSource(unit)
	if src == nil {
		return func() {}
	}
	// Per-worker and per-gate scopes live in the factory slice, outside the daemon's service cgroup.
	if ss, ok := src.(interface{ WithSlice(string) }); ok && slice != "" {
		ss.WithSlice(slice)
	}
	r := &procstat.Runner{
		Path:      procstat.Path(e.dir),
		Sampler:   &procstat.Sampler{Src: src, Root: os.Getpid(), Cores: runtime.NumCPU()},
		WalkEvery: resourceWalkEvery,
		// Code factories only: a folder factory's outputs/ are the user's kept deliverables.
		Workspaces: func() string {
			if c, err := config.Load(e.file(), e.opts()); err != nil || c.Folder() {
				return ""
			}
			return filepath.Join(repoRoot(e.dir), ".worktrees")
		},
	}
	sctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); r.Run(sctx, resourceEvery) }()
	return func() { cancel(); <-done }
}
