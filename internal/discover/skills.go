package discover

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
)

const (
	skillsOfficialURL = "https://www.skills.sh/official"
	skillsSearchURL   = "https://www.skills.sh/api/search?q="
	skillsCache       = "skills-official.json"
	skillsSourceID    = "skills.sh"
	searchTerms       = 3
)

var (
	ownerHref = regexp.MustCompile(`href="/([a-z0-9][a-z0-9._-]*)"`)
	nonOwner  = map[string]bool{"about": true, "agent": true, "audits": true, "contact": true, "docs": true,
		"official": true, "packs": true, "privacy": true, "terms": true, "topic": true, "trending": true}
)

// parseOwners extracts the official owner slugs from the skills.sh/official HTML.
func parseOwners(html string) []string {
	set := map[string]bool{}
	for _, m := range ownerHref.FindAllStringSubmatch(html, -1) {
		if !nonOwner[m[1]] {
			set[m[1]] = true
		}
	}
	out := make([]string, 0, len(set))
	for o := range set {
		out = append(out, o)
	}
	sort.Strings(out)
	return out
}

func officialOwners(ctx context.Context, env Env) (map[string]bool, error) {
	var owners []string
	if b, ok := env.cached(skillsCache); ok && json.Unmarshal(b, &owners) == nil && len(owners) > 0 {
		return toSet(owners), nil
	}
	b, err := env.fetch(ctx, skillsOfficialURL)
	if err != nil {
		return nil, err
	}
	owners = parseOwners(string(b))
	if len(owners) == 0 {
		return nil, fmt.Errorf("parse: no owners")
	}
	enc, _ := json.Marshal(owners)
	env.store(skillsCache, enc)
	return toSet(owners), nil
}

func toSet(xs []string) map[string]bool {
	m := make(map[string]bool, len(xs))
	for _, x := range xs {
		m[x] = true
	}
	return m
}

type searchHit struct {
	ID       string `json:"id"`
	Source   string `json:"source"`
	SkillID  string `json:"skillId"`
	Name     string `json:"name"`
	Installs int    `json:"installs"`
}

// SkillResult is the outcome of the skills.sh query.
type SkillResult struct {
	Recs       []Rec
	Skipped    []Skip
	Failed     int // audit_failed
	Unresolved int // audit_unresolved
}

// Skills searches skills.sh for the first three terms, keeps hits from official owners, audits
// the best candidates (ranked first, so at most the 5 kept plus the dropped ones are fetched)
// and returns at most 5.
func Skills(ctx context.Context, terms []string, env Env) SkillResult {
	var res SkillResult
	owners, err := officialOwners(ctx, env)
	if err != nil {
		res.Skipped = []Skip{{skillsSourceID, err.Error()}}
		return res
	}
	cands := map[string]Rec{}
	for i, t := range terms {
		if i >= searchTerms {
			break
		}
		b, err := env.fetch(ctx, skillsSearchURL+url.QueryEscape(t))
		if err == nil {
			var r struct {
				Skills []searchHit `json:"skills"`
			}
			if err = json.Unmarshal(b, &r); err == nil {
				for _, h := range r.Skills {
					owner, _, _ := strings.Cut(h.Source, "/")
					if !owners[strings.ToLower(owner)] || h.SkillID == "" {
						continue
					}
					if _, dup := cands[h.ID]; dup {
						continue
					}
					cands[h.ID] = skillRec(h, terms)
				}
			}
		}
		if err != nil && len(res.Skipped) == 0 {
			res.Skipped = []Skip{{skillsSourceID, "search " + t + ": " + err.Error()}}
		}
	}
	list := make([]Rec, 0, len(cands))
	for _, r := range cands {
		list = append(list, r)
	}
	// Rank only orders and caps per kind; audit in ranked order over the whole list.
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a.Hits != b.Hits {
			return a.Hits > b.Hits
		}
		if a.Installs != b.Installs {
			return a.Installs > b.Installs
		}
		return a.ID < b.ID
	})
	for _, r := range list {
		if len(res.Recs) >= capPerKind {
			break
		}
		switch auditSkill(ctx, env, r) {
		case auditOK:
			res.Recs = append(res.Recs, r)
		case auditFailed:
			res.Failed++
		default:
			res.Unresolved++
		}
	}
	return res
}

func skillRec(h searchHit, terms []string) Rec {
	name := h.Name
	if name == "" {
		name = h.SkillID
	}
	hit := termHits(terms, name+" "+h.SkillID+" "+h.Source)
	n := len(hit)
	if n == 0 {
		n = 1 // found by a search term
	}
	owner, _, _ := strings.Cut(h.Source, "/")
	return Rec{
		ID: "skill:" + h.Source + "/" + h.SkillID, Kind: "skill", Name: name,
		Source: "skills.sh:" + h.Source + "/" + h.SkillID,
		Why:    fmt.Sprintf("official skill from %s; %d installs", owner, h.Installs),
		Hits:   n, Installs: h.Installs, Type: "skill", Trust: "official",
		repo: h.Source, skillID: h.SkillID,
	}
}

type auditResult int

const (
	auditOK auditResult = iota
	auditFailed
	auditUnresolved
)

// auditSkill fetches SKILL.md from raw.githubusercontent.com (static host, no GitHub API) and
// scans it with the same static scan as `efk kit audit-skill`.
func auditSkill(ctx context.Context, env Env, r Rec) auditResult {
	base := "https://raw.githubusercontent.com/" + r.repo + "/HEAD/"
	for i, p := range []string{"skills/" + r.skillID + "/SKILL.md", r.skillID + "/SKILL.md", "SKILL.md"} {
		st, b, err := env.Src.Get(ctx, base+p)
		if err != nil || st != 200 {
			continue
		}
		body := string(b)
		if i == 2 && skillName(body) != r.skillID {
			continue
		}
		if len(kit.ScanSkillText(body)) > 0 {
			return auditFailed
		}
		return auditOK
	}
	return auditUnresolved
}

func skillName(md string) string {
	if !strings.HasPrefix(md, "---\n") {
		return ""
	}
	end := strings.Index(md[4:], "\n---")
	if end < 0 {
		return ""
	}
	var fm struct {
		Name string `yaml:"name"`
	}
	if yaml.Unmarshal([]byte(md[4:4+end]), &fm) != nil {
		return ""
	}
	return fm.Name
}
