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
}

// Run derives terms, queries every source (a failed source is skipped, never fatal), merges the
// embedded catalogue suggestions and returns the ranked result. installed are the kit ids
// already on the board.
func Run(ctx context.Context, in interview.Intent, repoRoot string, env Env, installed []string) Result {
	terms := Terms(in, repoRoot)
	res := Result{Terms: terms, Skipped: []Skip{}}
	var recs []Rec
	for _, s := range kit.Suggest(in.Packs, []string{"PLAN", "PRODUCE", "VERIFY", "RELEASE"}, installed) {
		e, err := kit.Find(s.ID)
		if err != nil {
			continue
		}
		cmd := "efk kit add " + e.ID
		recs = append(recs, Rec{ID: e.ID, Kind: "catalogue", Name: e.ID, Source: e.Source, Why: s.Why,
			Install: &cmd, Hits: s.Score, Type: e.Type, Trust: e.Trust, Stage: s.Stage})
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
	return res
}

// Summary is a one-line description for human output.
func (r Rec) Summary() string {
	return fmt.Sprintf("[%s] %s: %s (%s)", r.Kind, r.Name, r.Why, r.Source)
}
