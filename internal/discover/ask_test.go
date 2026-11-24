package discover

import (
	"context"
	"strings"
	"testing"
)

// Each recommendation carries the question the operator puts to the human: what it is, why it
// is suggested, what accepting does, where it comes from, and the two answers.
func TestAskPerKind(t *testing.T) {
	for _, c := range []struct {
		r    Rec
		want []string
	}{
		{Rec{ID: "gh-cli", Kind: "catalogue", Name: "gh-cli", Type: "cli", Why: "Opens PRs with your gh login.", Source: "https://cli.github.com", requires: []string{"cli:gh"}},
			[]string{"Add gh-cli (command-line tool) to this factory?", "Why: Opens PRs with your gh login.", "Needs: gh.", "Source: https://cli.github.com."}},
		{Rec{ID: "linkedin-posting", Kind: "catalogue", Name: "linkedin-posting", Type: "cli", Why: "Posts", Source: "https://l", requires: []string{"oauth:linkedin"}},
			[]string{"Why: Posts.", "Needs: linkedin login."}},
		{Rec{ID: "skill:anthropics/skills/pdf", Kind: "skill", Name: "pdf", Why: "official skill from anthropics; matches: pdf; 9 installs", Source: "skills.sh:anthropics/skills/pdf", repo: "anthropics/skills"},
			[]string{`Add the skill "pdf" (from anthropics/skills) to this factory?`, "every PRODUCE worker", "Why: official skill from anthropics; matches: pdf; 9 installs.", "Source: skills.sh:anthropics/skills/pdf."}},
		{Rec{ID: "mcp:github", Kind: "mcp", Name: "GitHub", Why: "repos and issues (matches: github)", Source: "mcpservers.org:https://g"},
			[]string{`Record the MCP server "GitHub" for this factory?`, "workers do not get it yet", "Source: mcpservers.org:https://g.", "If yes, which command starts it?"}},
	} {
		got := askFor(c.r)
		for _, w := range c.want {
			if !strings.Contains(got, w) {
				t.Errorf("%s: %q lacks %q", c.r.ID, got, w)
			}
		}
		if !strings.HasSuffix(got, " Accept or decline?") || strings.Contains(got, "..") {
			t.Errorf("%s: %q", c.r.ID, got)
		}
	}
}

// Run fills the question and the decline command on every recommendation.
func TestRunAsksEveryRecommendation(t *testing.T) {
	res := Run(context.Background(), intentFor([]string{"sdlc"}), repoWith(t, "go.mod"), skillEnv(t, &fakeSrc{fail: true}, nil), nil)
	if len(res.Recommendations) == 0 {
		t.Fatal("no recommendations")
	}
	for _, r := range res.Recommendations {
		if r.Ask != askFor(r) || r.Decline != "efk kit decline "+r.ID {
			t.Fatalf("%+v", r)
		}
	}
	for _, r := range res.Recommendations {
		if r.ID == "go-test" && !strings.Contains(r.Ask, "Needs: go.") {
			t.Fatalf("catalogue requirement missing: %q", r.Ask)
		}
	}
}
