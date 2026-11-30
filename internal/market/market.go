// Package market is the shared-pack marketplace. A pack is the shareable part of a factory's
// intent: goals, constraints, never-without-me and workflows. It never carries commands, repo
// names, models, harnesses, examples, clarifications or time zones: the installer's own efk
// compiles roles and gates from their own folder, and they approve the config as usual.
// The registry is a public GitHub repo (RegistryRepo). efk reads its index.json and pack files
// over HTTPS. Publishing needs no GitHub account: efk sends the pack to the relay
// (site/api/packs.mjs), which opens the pull request there with its own GitHub App.
package market

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
)

// Schema is the only pack file version this efk reads and writes. 2: author is a Contact and the
// registry file carries edit_key_sha256 (packs are shared through the relay, no GitHub account).
const Schema = 2

// MaxPackBytes caps a pack file (export output, publish input, registry download).
const MaxPackBytes = 64 << 10

// maxWorkflows matches the interview's own limit (interview.PutWorkflow).
const maxWorkflows = 10

var (
	idRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$`)
	editHash = regexp.MustCompile(`^[0-9a-f]{64}$`)
	// contactRe is the value rule per Contact kind. The relay (site/api/packs.mjs) and the
	// registry's scripts/check-pack.sh hold the same rules.
	contactRe = map[string]*regexp.Regexp{
		"github":  regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$`),
		"x":       regexp.MustCompile(`^[A-Za-z0-9_]{1,15}$`),
		"website": regexp.MustCompile(`^https://[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~%!$&'()*+,;=:@/-]*)?$`),
		"email":   regexp.MustCompile(`^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$`),
	}
)

// Pack is one shareable pipeline (packs/<id>/pack.json in the registry).
type Pack struct {
	Schema  int      `json:"schema"`
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Summary string   `json:"summary"`
	Author  *Contact `json:"author,omitempty"`
	// EditKeySHA256 is written by the relay: sha256 (hex) of the author's edit key. Only the holder
	// of that key can update the pack through the relay. Export and publish never set it.
	EditKeySHA256  string               `json:"edit_key_sha256,omitempty"`
	Goals          []string             `json:"goals"`
	Constraints    []string             `json:"constraints,omitempty"`
	NeverWithoutMe []string             `json:"never_without_me,omitempty"`
	Workflows      []interview.Workflow `json:"workflows"`
}

// Contact is how people reach a pack's author. It is public: the registry and the app show it.
type Contact struct {
	Kind  string `json:"kind"` // github | x | website | email
	Value string `json:"value"`
}

func (c Contact) valid() bool {
	re := contactRe[c.Kind]
	return re != nil && len(c.Value) <= 200 && re.MatchString(c.Value)
}

// ParseContact reads "<kind>:<value>", e.g. "github:alice", "x:alice", "website:https://alice.dev",
// "email:alice@example.com". One leading @ is dropped from a GitHub or X value ("x:@alice").
func ParseContact(s string) (Contact, error) {
	kind, value, _ := strings.Cut(strings.TrimSpace(s), ":")
	c := Contact{Kind: strings.ToLower(kind), Value: strings.TrimSpace(value)}
	if c.Kind == "github" || c.Kind == "x" {
		c.Value = strings.TrimPrefix(c.Value, "@")
	}
	if !c.valid() {
		return Contact{}, invalid("--contact must be github:<login>, x:<handle>, website:<https://address> or email:<address>")
	}
	return c, nil
}

func invalid(format string, a ...any) error {
	return efkerr.New("MARKET_PACK_INVALID", fmt.Sprintf(format, a...))
}

// Parse decodes a pack strictly (unknown keys, trailing data and oversize input are refused)
// and validates it.
func Parse(b []byte) (Pack, error) {
	var p Pack
	if len(b) > MaxPackBytes {
		return p, invalid("pack is over 64 KB")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil {
		return p, invalid("not a pack file: %v", err)
	}
	if dec.More() {
		return p, invalid("not a pack file: data after the pack object")
	}
	return p, Validate(p)
}

// Validate checks structure, then scans every text field with the skill audit's text scan.
func Validate(p Pack) error {
	if p.Schema != Schema {
		return invalid("schema must be %d", Schema)
	}
	if !idRe.MatchString(p.ID) {
		return invalid("id must match %s", idRe.String())
	}
	if !text(p.Name, 80) {
		return invalid("name is required (at most 80 characters)")
	}
	if !text(p.Summary, 280) {
		return invalid("summary is required (at most 280 characters)")
	}
	if p.Author != nil && !p.Author.valid() {
		return invalid("author: kind is github, x, website or email, and the value a GitHub login, an X handle, an https:// address or an email address (at most 200 characters)")
	}
	if p.EditKeySHA256 != "" && !editHash.MatchString(p.EditKeySHA256) {
		return invalid("edit_key_sha256 must be 64 lowercase hex characters")
	}
	if len(p.Goals) == 0 {
		return invalid("goals: at least one goal")
	}
	for _, l := range []struct {
		name  string
		items []string
	}{{"goals", p.Goals}, {"constraints", p.Constraints}, {"never_without_me", p.NeverWithoutMe}} {
		if len(l.items) > 20 {
			return invalid("%s: at most 20 items", l.name)
		}
		for _, x := range l.items {
			if !text(x, 300) {
				return invalid("%s: each item is 1-300 characters", l.name)
			}
		}
	}
	if len(p.Workflows) == 0 || len(p.Workflows) > maxWorkflows {
		return invalid("workflows: 1-%d workflows", maxWorkflows)
	}
	seen := map[string]bool{}
	for _, w := range p.Workflows {
		if err := interview.ValidateWorkflow(w); err != nil {
			return invalid("workflow %s", strings.TrimPrefix(err.Error(), "WORKFLOW_INVALID: "))
		}
		if seen[w.ID] {
			return invalid("workflow %s: duplicate id", w.ID)
		}
		seen[w.ID] = true
		if len(w.Examples) > 0 || len(w.Clarifications) > 0 || w.Timezone != "" {
			return invalid("workflow %s: examples, clarifications and timezone are personal; remove them", w.ID)
		}
	}
	if blockers := kit.ScanSkillText(Text(p)); len(blockers) > 0 {
		return efkerr.New("MARKET_PACK_UNSAFE", strings.Join(blockers, "; "))
	}
	return nil
}

// text: one line, non-blank after trimming, at most max runes. A newline inside a list item would
// split it into two answers on install.
func text(s string, max int) bool {
	return strings.TrimSpace(s) != "" && utf8.RuneCountInString(s) <= max && !strings.ContainsAny(s, "\r\n")
}

// Text is every human-written string of p, one per line, for the audit scan.
func Text(p Pack) string {
	lines := []string{p.Name, p.Summary}
	lines = append(lines, p.Goals...)
	lines = append(lines, p.Constraints...)
	lines = append(lines, p.NeverWithoutMe...)
	for _, w := range p.Workflows {
		lines = append(lines, w.Name, w.Trigger, w.Schedule, w.CheckedBy, w.DoneWhen, w.ShipsTo)
		for _, s := range w.Steps {
			lines = append(lines, s.Do, s.Tool)
			lines = append(lines, s.Inputs...)
			lines = append(lines, s.Outputs...)
		}
	}
	return strings.Join(lines, "\n")
}

// FromIntent drafts a pack from a recorded intent. The personal fields are dropped; name and
// summary stay as given (a draft with an empty name fails Validate until the human writes one).
func FromIntent(in interview.Intent, id, name, summary string) Pack {
	p := Pack{Schema: Schema, ID: id, Name: name, Summary: summary,
		Goals: in.Goals, Constraints: in.Constraints, NeverWithoutMe: in.NeverWithoutMe,
		Workflows: make([]interview.Workflow, 0, len(in.Workflows))}
	for _, w := range in.Workflows {
		w.Examples, w.Clarifications, w.Timezone = nil, nil, ""
		p.Workflows = append(p.Workflows, w)
	}
	return p
}

// Seed builds a new interview state holding p: goals, constraints and never-without-me become
// answers (one item per line), and each workflow is recorded unprobed, so the human continues
// the normal interview (metrics, cadence, harness, the repo and merge questions, gap questions, one
// follow-up pass per workflow) before `efk interview done`.
func Seed(p Pack) (*interview.State, error) {
	s := interview.NewState()
	for _, a := range []struct {
		id    string
		items []string
	}{{"goals", p.Goals}, {"constraints", p.Constraints}, {"never", p.NeverWithoutMe}} {
		if len(a.items) == 0 {
			continue
		}
		if err := s.Answer(a.id, strings.Join(a.items, "\n")); err != nil {
			return nil, err
		}
		// The trailing newline keeps the stored answer in newline mode (interview.splitList), so a
		// one-item list such as "Ship features, fix bugs" stays one item.
		s.Answers[a.id] += "\n"
	}
	for _, w := range p.Workflows {
		if err := s.PutWorkflow(w); err != nil {
			return nil, err
		}
	}
	return s, nil
}
