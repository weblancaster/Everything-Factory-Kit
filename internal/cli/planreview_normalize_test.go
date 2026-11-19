package cli

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
)

// Each shape below was written by a real plan reviewer and failed ingest before normalizeReview.
func TestParseReviewNormalizesDrift(t *testing.T) {
	p := plan.Plan{ID: "p1", Tier: "standard", Tasks: []plan.Task{{ID: "a", Description: "Write out.txt\nthen run the tests"}}}
	text := reviewPlanText(p)
	cases := map[string]string{
		"lowercase verdict": `{"verdict":"block","findings":[{"id":"f1","severity":"blocker","text":"x","quote":"then run the tests"}]}`,
		"missing id":        `{"verdict":"BLOCK","findings":[{"severity":"blocker","text":"x","quote":"then run the tests"}]}`,
		"blockers key":      `{"verdict":"BLOCK","blockers":[{"id":"b1","title":"t","detail":"d","quote":"then run the tests"}],"notes":[{"id":"n1","title":"t","detail":"d"}]}`,
		"severity case":     `{"verdict":"Block","findings":[{"id":"f1","severity":"Blocker","text":"x","quote":"then run the tests"}]}`,
	}
	for name, raw := range cases {
		r, n, err := parseReview([]byte(raw), text)
		if err != nil || n != 1 || r.Verdict != "BLOCK" {
			t.Fatalf("%s: n=%d verdict=%q err=%v", name, n, r.Verdict, err)
		}
		for _, f := range r.Findings {
			if f.ID == "" || strings.TrimSpace(f.Text) == "" {
				t.Fatalf("%s: finding not normalized: %+v", name, f)
			}
		}
	}
	r, _, _ := parseReview([]byte(cases["blockers key"]), text)
	if len(r.Findings) != 2 || r.Findings[0].Text != "t\nd" || r.Findings[1].Severity != "note" {
		t.Fatalf("blockers/notes fold: %+v", r.Findings)
	}
	r, _, _ = parseReview([]byte(`{"verdict":"BLOCK","findings":[{"id":"f1","severity":"note","text":"a"},{"severity":"blocker","text":"b","quote":"then run the tests"}]}`), text)
	if r.Findings[1].ID != "f2" {
		t.Fatalf("assigned id collides: %q", r.Findings[1].ID)
	}
	// Anchoring is not relaxed: a blocker with neither line nor quote is still rejected.
	if _, _, err := parseReview([]byte(`{"verdict":"BLOCK","blockers":[{"id":"b1","title":"t","detail":"d"}]}`), text); err == nil || !strings.Contains(err.Error(), "line") {
		t.Fatalf("unanchored blocker accepted: %v", err)
	}
	if _, _, err := parseReview([]byte(`{"verdict":"maybe","findings":[]}`), text); err == nil {
		t.Fatal("bad verdict accepted")
	}
}
