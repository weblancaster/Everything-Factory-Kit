package cli

import (
	"os"
	"path/filepath"
	"testing"
)

// AC-W1-6: no task id, workspace or root means no identity variables at all, never empty or
// relative ones.
func TestGateIdentity(t *testing.T) {
	for _, in := range [][3]string{{"", "/w", "/r"}, {"p.s1", "", "/r"}, {"p.s1", "/w", ""}} {
		if got := gateIdentity(in[0], in[1], in[2]); got != nil {
			t.Fatalf("gateIdentity(%q): %q, want nil", in, got)
		}
	}
	got := gateIdentity("p.s1", "/w/x", "/r")
	want := []string{"EFK_TASK_ID=p.s1", "EFK_WORKSPACE=/w/x", "EFK_ROOT=/r"}
	if len(got) != 3 || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("%q, want %q", got, want)
	}
	cwd, _ := os.Getwd()
	if got := gateIdentity("p.s1", "w", "."); len(got) != 3 || got[1] != "EFK_WORKSPACE="+filepath.Join(cwd, "w") || got[2] != "EFK_ROOT="+cwd {
		t.Fatalf("relative paths: %q", got)
	}
}
