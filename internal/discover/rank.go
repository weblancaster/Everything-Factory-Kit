package discover

import "sort"

const capPerKind = 5

// Rec is one recommendation. The human decides each one: Install is the command for a yes,
// Decline the command for a no, and Ask the question that puts it to them.
type Rec struct {
	ID     string `json:"id"`
	Kind   string `json:"kind"` // skill | mcp | catalogue
	Name   string `json:"name"`
	Source string `json:"source"`
	Why    string `json:"why"`
	// Decision is the human's answer so far: undecided | accepted | declined (set by the CLI).
	Decision string  `json:"decision,omitempty"`
	Ask      string  `json:"ask"`
	Install  *string `json:"install"`
	Decline  string  `json:"decline"`

	// Not in the JSON output: ranking inputs and the event payload.
	Hits     int    `json:"-"`
	Installs int    `json:"-"`
	Type     string `json:"-"` // event type: skill | mcp | <catalogue type>
	Trust    string `json:"-"`
	Stage    string `json:"-"`
	repo     string // skills: <owner>/<repo>
	skillID  string
	dir      string   // skills: the directory ResolveSkill picked in the repo ("." = the root)
	requires []string // catalogue: what the item needs on the machine (cli:<bin>, oauth:<provider>)
}

var kindOrder = map[string]int{"catalogue": 0, "skill": 1, "mcp": 2}

// Rank orders recs (catalogue, then skills, then MCP; within a kind by hits desc, installs desc,
// id asc) and keeps at most 5 per kind.
func Rank(recs []Rec) []Rec {
	out := append([]Rec(nil), recs...)
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		switch {
		case kindOrder[a.Kind] != kindOrder[b.Kind]:
			return kindOrder[a.Kind] < kindOrder[b.Kind]
		case a.Hits != b.Hits:
			return a.Hits > b.Hits
		case a.Installs != b.Installs:
			return a.Installs > b.Installs
		}
		return a.ID < b.ID
	})
	n := map[string]int{}
	kept := []Rec{}
	for _, r := range out {
		if n[r.Kind] < capPerKind {
			n[r.Kind]++
			kept = append(kept, r)
		}
	}
	return kept
}
