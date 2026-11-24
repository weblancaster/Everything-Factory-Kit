package discover

import (
	"context"
	"fmt"

	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
)

// Result is the `efk discover --json` document.
type Result struct {
	Terms           []string `json:"terms"`
	Recommendations []Rec    `json:"recommendations"`
	Skipped         []Skip   `json:"skipped"`
	AuditFailed     int      `json:"audit_failed"`
	AuditUnresolved int      `json:"audit_unresolved"`
	// Planning is set by the CLI, not Run: the built-in planning skill and the intent's gaps.
	Planning *interview.PlanningHint `json:"planning,omitempty"`
	// Undecided (the ids still waiting for the human's accept or decline) and Next are set by
	// the CLI, not Run.
	Undecided []string `json:"undecided"`
	Next      string   `json:"next,omitempty"`
}

// Run derives terms, queries every source (a failed source is skipped, never fatal), merges the
// embedded catalogue suggestions and returns the ranked result. installed are the kit ids
// already on the board. Every recommendation carries the question for the human (Ask) and the
// commands for a yes (Install) and a no (Decline).
func Run(ctx context.Context, in interview.Intent, repoRoot string, env Env, installed []string) Result {
	terms := Classified(in, repoRoot)
	res := Result{Terms: termTexts(terms), Skipped: []Skip{}}
	toolchain := map[string]bool{}
	for _, t := range terms {
		if t.Class == classToolchain {
			toolchain[t.Text] = true
		}
	}
	var recs []Rec
	for _, s := range kit.Suggest(in.Packs, []string{"PLAN", "PRODUCE", "VERIFY", "RELEASE"}, installed) {
		e, err := kit.Find(s.ID)
		if err != nil {
			continue
		}
		if len(toolchain) > 0 && len(e.Toolchains) > 0 && !anyIn(e.Toolchains, toolchain) {
			continue
		}
		cmd := "efk kit add " + e.ID
		recs = append(recs, Rec{ID: e.ID, Kind: "catalogue", Name: e.ID, Source: e.Source, Why: s.Why,
			Install: &cmd, Hits: s.Score, Type: e.Type, Trust: e.Trust, Stage: s.Stage, requires: e.Requires})
	}
	sk := Skills(ctx, terms, env)
	recs = append(recs, sk.Recs...)
	res.Skipped = append(res.Skipped, sk.Skipped...)
	res.AuditFailed, res.AuditUnresolved = sk.Failed, sk.Unresolved
	m, skip := MCP(ctx, terms, env)
	recs = append(recs, m...)
	res.Skipped = append(res.Skipped, skip...)
	res.Recommendations = Rank(recs)
	if res.Recommendations == nil {
		res.Recommendations = []Rec{}
	}
	for i := range res.Recommendations {
		r := &res.Recommendations[i]
		r.Ask, r.Decline = askFor(*r), "efk kit decline "+r.ID
	}
	return res
}

// Summary is a one-line description for human output.
func (r Rec) Summary() string {
	return fmt.Sprintf("[%s] %s: %s (%s)", r.Kind, r.Name, r.Why, r.Source)
}

func anyIn(xs []string, set map[string]bool) bool {
	for _, x := range xs {
		if set[x] {
			return true
		}
	}
	return false
}
