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

// Drift seen in .factory/daemon.log after the first normalizeReview pass.
func TestParseReviewDaemonLogDrift(t *testing.T) {
	p := plan.Plan{ID: "p1", Tier: "standard", Tasks: []plan.Task{{ID: "a", Description: "Write out.txt\nthen run the tests"}}}
	text := reviewPlanText(p)
	blk := `"findings":[{"id":"f1","severity":"blocker","text":"x","quote":"then run the tests"}]`
	for _, v := range []string{"changes-requested", "changes_requested", "Changes Requested", "reject", "rejected", "fail"} {
		if r, _, err := parseReview([]byte(`{"verdict":"`+v+`",`+blk+`}`), text); err != nil || r.Verdict != "BLOCK" {
			t.Fatalf("verdict %q: got %q err=%v", v, r.Verdict, err)
		}
	}
	for _, v := range []string{"approve", "approved", "pass", "ok"} {
		if r, _, err := parseReview([]byte(`{"verdict":"`+v+`","findings":[]}`), text); err != nil || r.Verdict != "PASS" {
			t.Fatalf("verdict %q: got %q err=%v", v, r.Verdict, err)
		}
	}
	// "finding B1 has no text": reviewer wrote summary+detail.
	r, _, err := parseReview([]byte(`{"verdict":"BLOCK","findings":[{"id":"B1","severity":"blocker","summary":"s","detail":"d","quote":"then run the tests"}]}`), text)
	if err != nil || r.Findings[0].Text != "s\nd" {
		t.Fatalf("summary/detail: %+v err=%v", r.Findings, err)
	}
	// BLOCK with only notes stays rejected, but the error tells the reviewer how to fix it.
	_, _, err = parseReview([]byte(`{"verdict":"BLOCK","findings":[{"id":"n1","severity":"note","text":"a"}]}`), text)
	if err == nil || !strings.Contains(err.Error(), `"severity":"blocker"`) {
		t.Fatalf("notes-only BLOCK: %v", err)
	}
	// Out-of-range line stays rejected (anchoring is a safety rule).
	if _, _, err := parseReview([]byte(`{"verdict":"BLOCK","findings":[{"id":"f1","severity":"blocker","text":"x","line":176}]}`), text); err == nil || !strings.Contains(err.Error(), "not a non-blank plan line") {
		t.Fatalf("out-of-range line accepted: %v", err)
	}
}
