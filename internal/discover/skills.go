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
	maxAudits         = 15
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

// Skills searches skills.sh for the first three toolchain/pack terms, keeps hits from official owners, audits
// the best candidates (ranked first, so at most the 5 kept plus the dropped ones are fetched)
// and returns at most 5.
func Skills(ctx context.Context, terms []Term, env Env) SkillResult {
	var res SkillResult
	var queries []string
	for _, t := range terms {
		if (t.Class == classToolchain || t.Class == classPack) && len(queries) < searchTerms {
			queries = append(queries, t.Text)
		}
	}
	if len(queries) == 0 {
		return res
	}
	owners, err := officialOwners(ctx, env)
	if err != nil {
		res.Skipped = []Skip{{skillsSourceID, err.Error()}}
		return res
	}
	cands := map[string]Rec{}
	for _, t := range queries {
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
	audited := 0
	for _, r := range list {
		if len(res.Recs) >= capPerKind || audited >= maxAudits {
			break
		}
		audited++
		ar, desc := auditSkill(ctx, env, r)
		switch ar {
		case auditOK:
			matched, hits, anchored := scoreFields(terms, r.Name+" "+r.skillID, desc)
			if !anchored {
				continue
			}
			r.Hits = hits
			r.Why = skillWhy(r, matched)
			res.Recs = append(res.Recs, r)
		case auditFailed:
			res.Failed++
		default:
			res.Unresolved++
		}
	}
	return res
}

func skillWhy(r Rec, matched []string) string {
	owner, _, _ := strings.Cut(r.repo, "/")
	return fmt.Sprintf("official skill from %s; matches: %s; %d installs", owner, strings.Join(matched, ", "), r.Installs)
}

func skillRec(h searchHit, terms []Term) Rec {
	name := h.Name
	if name == "" {
		name = h.SkillID
	}
	matched, hits, _ := scoreFields(terms, name+" "+h.SkillID, "")
	r := Rec{
		ID: "skill:" + h.Source + "/" + h.SkillID, Kind: "skill", Name: name,
		Source: "skills.sh:" + h.Source + "/" + h.SkillID,
		Hits:   hits, Installs: h.Installs, Type: "skill", Trust: "official",
		repo: h.Source, skillID: h.SkillID,
	}
	r.Why = skillWhy(r, matched)
	return r
}

type auditResult int

const (
	auditOK auditResult = iota
	auditFailed
	auditUnresolved
)

// auditSkill fetches SKILL.md from raw.githubusercontent.com (static host, no GitHub API) and
// scans it with the same static scan as `efk kit audit-skill`.
func auditSkill(ctx context.Context, env Env, r Rec) (auditResult, string) {
	base := "https://raw.githubusercontent.com/" + r.repo + "/HEAD/"
	for i, p := range []string{"skills/" + r.skillID + "/SKILL.md", r.skillID + "/SKILL.md", "SKILL.md"} {
		st, b, err := env.Src.Get(ctx, base+p)
		if err != nil || st != 200 {
			continue
		}
		body := string(b)
		name, desc := frontmatter(body)
		if i == 2 && name != r.skillID {
			continue
		}
		if len(kit.ScanSkillText(body)) > 0 {
			return auditFailed, ""
		}
		return auditOK, desc
	}
	return auditUnresolved, ""
}

func frontmatter(md string) (name, description string) {
	if !strings.HasPrefix(md, "---\n") {
		return "", ""
	}
	end := strings.Index(md[4:], "\n---")
	if end < 0 {
		return "", ""
	}
	var fm struct {
		Name        string `yaml:"name"`
		Description string `yaml:"description"`
	}
	if yaml.Unmarshal([]byte(md[4:4+end]), &fm) != nil {
		return "", ""
	}
	return fm.Name, fm.Description
}
