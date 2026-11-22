package cli

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
)

func TestNormalizeRecommendationTrimsAndCaps(t *testing.T) {
	long := strings.Repeat("é", 600)
	r := ReviewFile{Verdict: "BLOCK", Findings: []ReviewFinding{
		{ID: "f1", Severity: "blocker", Text: "x", Recommendation: "  add depends_on  "},
		{ID: "f2", Severity: "note", Text: "y", Recommendation: long},
		{ID: "f3", Severity: "note", Text: "z", Recommendation: "   "},
	}}
	normalizeReview(&r)
	if got := r.Findings[0].Recommendation; got != "add depends_on" {
		t.Fatalf("trim: %q", got)
	}
	got := r.Findings[1].Recommendation
	if n := len([]rune(got)); n != maxRecommendationRunes || !strings.HasSuffix(got, "…") {
		t.Fatalf("cap: %d runes, %q", n, got[len(got)-4:])
	}
	if r.Findings[2].Recommendation != "" {
		t.Fatalf("blank kept: %q", r.Findings[2].Recommendation)
	}
}

func TestParseReviewWithoutRecommendationValid(t *testing.T) {
	p := plan.Plan{ID: "p1", Tier: "standard", Tasks: []plan.Task{{ID: "a", Description: "Write out.txt\nthen run the tests"}}}
	text := reviewPlanText(p)
	for _, rec := range []string{"", `,"recommendation":"Split task a"`} {
		raw := `{"verdict":"BLOCK","findings":[{"id":"f1","severity":"blocker","text":"x","quote":"then run the tests"` + rec + `}]}`
		if _, n, err := parseReview([]byte(raw), text); err != nil || n != 1 {
			t.Fatalf("%q: n=%d err=%v", rec, n, err)
		}
	}
}

func TestRecommendationInCapsules(t *testing.T) {
	p := plan.Plan{ID: "p1", Tier: "standard", Tasks: []plan.Task{{ID: "a", Description: "d"}}}
	with := ReviewFinding{ID: "b1", Severity: "blocker", Text: "bad", Recommendation: "Add depends_on: a"}
	without := ReviewFinding{ID: "b2", Severity: "blocker", Text: "worse"}
	line := "  Recommended change: Add depends_on: a\n"
	for name, s := range map[string]string{
		"revise blockers": reviseDescription(p, []ReviewFinding{with}, nil, ""),
		"revise notes":    reviseDescription(p, []ReviewFinding{without}, []ReviewFinding{with}, ""),
		"prior":           priorSection([]ReviewFinding{with}),
	} {
		if !strings.Contains(s, line) {
			t.Fatalf("%s: missing line in %q", name, s)
		}
	}
	if !strings.Contains(reviseDescription(p, []ReviewFinding{with}, nil, ""), "CONTEST it") {
		t.Fatal("revise capsule does not say the planner may contest")
	}
	for name, s := range map[string]string{
		"revise": reviseDescription(p, []ReviewFinding{without}, nil, ""),
		"prior":  priorSection([]ReviewFinding{without}),
	} {
		if strings.Contains(s, "Recommended change") && name == "prior" || strings.Contains(s, "  Recommended change:") {
			t.Fatalf("%s: unexpected line in %q", name, s)
		}
	}
	if !strings.Contains(reviewInstructions("p1", "/x/review.json", ""), `"recommendation"`) {
		t.Fatal("review instructions omit recommendation")
	}
}

func TestPlanShowFindingsCarryRecommendation(t *testing.T) {
	blobs := eventlog.Blobs{Dir: t.TempDir()}
	raw, _ := json.Marshal([]ReviewFinding{
		{ID: "b1", Severity: "blocker", Text: "x", Recommendation: "Add depends_on: a"},
		{ID: "n1", Severity: "note", Text: "y", Recommendation: "Rename"},
	})
	sha, err := blobs.Put(raw)
	if err != nil {
		t.Fatal(err)
	}
	rv := &board.PlanReview{Verdict: "BLOCK", BlockerCount: 1, NoteCount: 1, FindingsSHA256: sha}
	for name, pl := range map[string]*board.Plan{
		"current": {Review: rv},
		"prior":   {PriorReview: rv},
	} {
		res := map[string]any{}
		addFindings(res, blobs, pl)
		pre := ""
		if name == "prior" {
			pre = "prior_"
		}
		out, _ := json.Marshal(res)
		var m map[string][]map[string]any
		_ = json.Unmarshal(out, &m)
		if m[pre+"blockers"][0]["recommendation"] != "Add depends_on: a" || m[pre+"notes"][0]["recommendation"] != "Rename" {
			t.Fatalf("%s: %s", name, out)
		}
	}
}
