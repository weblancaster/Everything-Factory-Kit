package eventlog

import "testing"

func TestNamesUnique(t *testing.T) {
	seen := map[string]bool{}
	for _, n := range Names {
		if seen[n] {
			t.Fatalf("duplicate %q", n)
		}
		seen[n] = true
	}
	for n := range NonMutating {
		if !seen[n] {
			t.Fatalf("NonMutating %q not in Names", n)
		}
	}
	for _, n := range []string{"config_applied", "config_reloaded", "config_reload_failed", "git_pinned"} {
		if !seen[n] {
			t.Fatalf("missing %q", n)
		}
	}
}

func TestIsKnown(t *testing.T) {
	if !IsKnown("claimed") || IsKnown("pr_merged") {
		t.Fatal("IsKnown wrong")
	}
}
