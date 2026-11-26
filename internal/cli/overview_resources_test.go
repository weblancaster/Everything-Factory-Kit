package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/overview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/procstat"
)

func overviewResources(t *testing.T) (*overview.Resources, bool) {
	t.Helper()
	c, out, e := run(t, nil, "overview", "--json")
	var ov struct {
		Daemon struct {
			Resources *overview.Resources `json:"resources"`
		} `json:"daemon"`
	}
	var raw struct {
		Daemon map[string]json.RawMessage `json:"daemon"`
	}
	if c != 0 || json.Unmarshal([]byte(out), &ov) != nil || json.Unmarshal([]byte(out), &raw) != nil {
		t.Fatal(out, e)
	}
	_, present := raw.Daemon["resources"]
	return ov.Daemon.Resources, present
}

func overviewSetup(t *testing.T) {
	t.Helper()
	workSetup(t, "")
	t.Setenv("HOME", t.TempDir())
	Register("overview", Overview(effect.NewRegistry()))
	_ = os.MkdirAll(".factory/locks", 0o755)
}

// AC-6: with no sample file, overview reports nulls quickly and never walks the disk.
func TestOverviewResourcesNoFileNeverWalks(t *testing.T) {
	overviewSetup(t)
	_ = os.MkdirAll(".worktrees/t1", 0o755)
	_ = os.WriteFile(".worktrees/t1/f", make([]byte, 100), 0o644)
	walks := 0
	orig := procstat.DirSize
	procstat.DirSize = func(d string) (int64, bool) { walks++; return orig(d) }
	t.Cleanup(func() { procstat.DirSize = orig })
	run(t, nil, "overview", "--json") // warm up (first-run caches), not timed
	start := time.Now()
	r, present := overviewResources(t)
	took := time.Since(start)
	if !present || r == nil || r.WorkspacesBytes != nil || r.SampledAt != nil || r.CPUPct != nil {
		t.Fatalf("present=%v %+v", present, r)
	}
	if walks != 0 {
		t.Fatalf("overview walked the disk %d times", walks)
	}
	if took >= 50*time.Millisecond {
		t.Fatalf("overview took %v", took)
	}
}

// AC-1 (fake sampler) and AC-12: a stale file from an earlier daemon reads as no recent sample;
// once the new daemon samples, overview reports the new values only.
func TestOverviewResourcesFromSampler(t *testing.T) {
	overviewSetup(t)
	path := procstat.Path(".factory")
	old := int64(999)
	oldAt := time.Now().Add(-time.Hour).UTC()
	if err := procstat.Write(path, procstat.File{PID: 1, SampledAt: oldAt, WorkspacesBytes: &old, WorkspacesSampledAt: &oldAt}); err != nil {
		t.Fatal(err)
	}
	r, _ := overviewResources(t)
	if r == nil || r.CPUPct != nil || r.MemBytes != nil || r.Processes != nil || r.WorkspacesBytes == nil || *r.WorkspacesBytes != 999 {
		t.Fatalf("stale: %+v", r)
	}
	_ = os.MkdirAll(".worktrees/t1", 0o755)
	_ = os.WriteFile(".worktrees/t1/f", make([]byte, 70), 0o644)
	ws, _ := filepath.Abs(".worktrees")
	runner := &procstat.Runner{Path: path, Sampler: &procstat.Sampler{Src: &fakeResSource{}, Root: os.Getpid(), Cores: 2},
		Workspaces: func() string { return ws }, WalkEvery: time.Minute}
	t1 := time.Now().Add(-2 * time.Second)
	for _, at := range []time.Time{t1, t1.Add(time.Second)} {
		if err := runner.Step(at); err != nil {
			t.Fatal(err)
		}
	}
	r, _ = overviewResources(t)
	if r == nil || r.CPUPct == nil || *r.CPUPct < 0 || *r.CPUPct > 100 || r.MemBytes == nil || *r.MemBytes <= 0 ||
		r.Processes == nil || *r.Processes < 1 || r.SampledAt == nil || r.WorkspacesBytes == nil || *r.WorkspacesBytes != 70 {
		t.Fatalf("fresh: %+v", r)
	}
	at, err := time.Parse(time.RFC3339, *r.SampledAt)
	if err != nil || time.Since(at) > 15*time.Second {
		t.Fatalf("sampled_at %q", *r.SampledAt)
	}
}
