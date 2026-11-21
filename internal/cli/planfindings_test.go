package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
)

// findingsViews returns `plan show g1` and `task show g1.plan-review`'s plan object.
func findingsViews(t *testing.T) map[string]map[string]any {
	t.Helper()
	Register("task", TaskAdd(effect.NewRegistry()))
	c, out, e := run(t, nil, "plan", "show", "g1")
	if c != 0 {
		t.Fatal(out, e)
	}
	var ps map[string]any
	if err := json.Unmarshal([]byte(out), &ps); err != nil {
		t.Fatal(err, out)
	}
	c, out, e = run(t, nil, "task", "show", "g1.plan-review")
	if c != 0 {
		t.Fatal(out, e)
	}
	var ts struct {
		Plan map[string]any `json:"plan"`
	}
	if err := json.Unmarshal([]byte(out), &ts); err != nil || ts.Plan == nil {
		t.Fatal(err, out)
	}
	return map[string]map[string]any{"plan show": ps, "task show": ts.Plan}
}

func wantLen(t *testing.T, view string, m map[string]any, key string, n int) {
	t.Helper()
	l, _ := m[key].([]any)
	if len(l) != n {
		t.Fatalf("%s: %s = %v, want %d entries (%v)", view, key, m[key], n, m)
	}
}

func wantAbsent(t *testing.T, view string, m map[string]any, keys ...string) {
	t.Helper()
	for _, k := range keys {
		if _, ok := m[k]; ok {
			t.Fatalf("%s: unexpected %s: %v", view, k, m[k])
		}
	}
}

func findingsBlob(t *testing.T, key string) string {
	t.Helper()
	p := boardOf(t).Plans["g1"]
	sha := ""
	if key == "review" && p.Review != nil {
		sha = p.Review.FindingsSHA256
	} else if key == "prior" && p.PriorReview != nil {
		sha = p.PriorReview.FindingsSHA256
	}
	if sha == "" {
		t.Fatal("no findings blob for", key)
	}
	return filepath.Join(".factory", "blobs", "sha256", sha)
}

func reReviewState(t *testing.T) {
	t.Helper()
	blockedPlan(t)
	revisePlanner(t, "- b1: FIX a\n- b2: FIX b\n")
	if c, out, e := run(t, nil, "plan", "revise", "g1"); c != 0 {
		t.Fatal(out, e)
	}
	daemonTicks(t, 2)
	if p := boardOf(t).Plans["g1"]; p.Review != nil || p.PriorReview == nil {
		t.Fatalf("not in re-review state: %+v", p)
	}
}

func TestFindingsBlockedPlan(t *testing.T) {
	blockedPlan(t)
	for v, m := range findingsViews(t) {
		wantLen(t, v, m, "blockers", 2)
		wantLen(t, v, m, "notes", 1)
		wantAbsent(t, v, m, "prior_review", "prior_blockers", "prior_notes", "findings_unavailable")
	}
}

func TestFindingsAfterRevise(t *testing.T) {
	blockedPlan(t)
	if c, out, e := run(t, nil, "plan", "revise", "g1"); c != 0 {
		t.Fatal(out, e)
	}
	for v, m := range findingsViews(t) {
		wantLen(t, v, m, "blockers", 2)
		wantLen(t, v, m, "notes", 1)
		wantAbsent(t, v, m, "prior_review", "prior_blockers", "prior_notes", "findings_unavailable")
	}
}

func TestFindingsReReviewState(t *testing.T) {
	reReviewState(t)
	for v, m := range findingsViews(t) {
		if m["prior_review"] == nil {
			t.Fatalf("%s: no prior_review: %v", v, m)
		}
		wantLen(t, v, m, "prior_blockers", 2)
		wantLen(t, v, m, "prior_notes", 1)
		wantAbsent(t, v, m, "review", "blockers", "notes", "findings_unavailable")
	}
}

func TestFindingsBlobMissing(t *testing.T) {
	blockedPlan(t)
	if err := os.Remove(findingsBlob(t, "review")); err != nil {
		t.Fatal(err)
	}
	for v, m := range findingsViews(t) {
		if m["findings_unavailable"] != true || m["review"] == nil {
			t.Fatalf("%s: %v", v, m)
		}
		wantAbsent(t, v, m, "blockers", "notes")
	}
}

func TestFindingsPriorBlobMissing(t *testing.T) {
	reReviewState(t)
	if err := os.Remove(findingsBlob(t, "prior")); err != nil {
		t.Fatal(err)
	}
	for v, m := range findingsViews(t) {
		if m["findings_unavailable"] != true || m["prior_review"] == nil {
			t.Fatalf("%s: %v", v, m)
		}
		wantAbsent(t, v, m, "prior_blockers", "prior_notes", "blockers", "notes")
	}
}

func TestFindingsBlobMalformed(t *testing.T) {
	blockedPlan(t)
	f := findingsBlob(t, "review")
	if err := os.Remove(f); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f, []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	for v, m := range findingsViews(t) {
		if m["findings_unavailable"] != true {
			t.Fatalf("%s: %v", v, m)
		}
		wantAbsent(t, v, m, "blockers", "notes")
	}
}
