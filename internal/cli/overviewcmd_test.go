package cli

import (
	"context"
	"encoding/json"
	"os"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
)

// AC-8: daemon.running mirrors the daemon lock, is always present, and the probe never creates the file.
func TestOverviewDaemonRunningFollowsLock(t *testing.T) {
	workSetup(t, "")
	t.Setenv("HOME", t.TempDir())
	Register("overview", Overview(effect.NewRegistry()))
	_ = os.MkdirAll(".factory/locks", 0o755)
	get := func() *bool {
		t.Helper()
		c, out, e := run(t, nil, "overview", "--json")
		var ov struct {
			Daemon map[string]json.RawMessage `json:"daemon"`
		}
		if c != 0 || json.Unmarshal([]byte(out), &ov) != nil {
			t.Fatal(out, e)
		}
		raw, ok := ov.Daemon["running"]
		if !ok {
			t.Fatalf("daemon.running missing: %s", out)
		}
		var r *bool
		if err := json.Unmarshal(raw, &r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	if r := get(); r == nil || *r {
		t.Fatalf("no lock file: want running=false, got %v", r)
	}
	if _, err := os.Stat(".factory/locks/daemon.lock"); !os.IsNotExist(err) {
		t.Fatal("overview created daemon.lock")
	}
	l, err := lock.Acquire(context.Background(), ".factory/locks/daemon.lock")
	if err != nil {
		t.Fatal(err)
	}
	if r := get(); r == nil || !*r {
		t.Fatalf("lock held: want running=true, got %v", r)
	}
	_ = l.Release()
	if r := get(); r == nil || *r {
		t.Fatalf("lock released: want running=false, got %v", r)
	}
}
