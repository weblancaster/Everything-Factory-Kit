package discover

import "strings"

// typeWords names a catalogue item's type in plain words.
var typeWords = map[string]string{"cli": "command-line tool", "mcp": "MCP server", "check": "check", "skill": "skill", "agent": "agent"}

// askFor is the question the operator puts to the human for r, one line in plain words: what it
// is, why it is suggested, what a yes does, where it comes from, and the two answers.
func askFor(r Rec) string {
	var b strings.Builder
	switch r.Kind {
	case "skill":
		b.WriteString(`Add the skill "` + r.Name + `" (from ` + r.repo + `) to this factory? EFK audits it, keeps a pinned copy in the factory and shows it to every PRODUCE worker.`)
	case "mcp":
		b.WriteString(`Record the MCP server "` + r.Name + `" for this factory? It is recorded only: workers do not get it yet.`)
	default:
		what := typeWords[r.Type]
		if what == "" {
			what = "tool"
		}
		b.WriteString("Add " + r.Name + " (" + what + ") to this factory?")
	}
	b.WriteString(" Why: " + sentence(r.Why))
	if needs := needsWords(r.requires); needs != "" {
		b.WriteString(" Needs: " + needs + ".")
	}
	b.WriteString(" Source: " + r.Source + ".")
	if r.Kind == "mcp" {
		b.WriteString(" If yes, which command starts it?")
	}
	b.WriteString(" Accept or decline?")
	return b.String()
}

// sentence ends s with exactly one period.
func sentence(s string) string { return strings.TrimRight(strings.TrimSpace(s), ".") + "." }

// needsWords renders catalogue requirements: cli:gh -> gh, oauth:linkedin -> linkedin login.
func needsWords(reqs []string) string {
	var out []string
	for _, q := range reqs {
		kind, name, ok := strings.Cut(q, ":")
		switch {
		case ok && kind == "cli":
			out = append(out, name)
		case ok && kind == "oauth":
			out = append(out, name+" login")
		default:
			out = append(out, q)
		}
	}
	return strings.Join(out, ", ")
}
