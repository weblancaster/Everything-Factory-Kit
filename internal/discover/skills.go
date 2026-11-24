package discover

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strings"
	"testing/fstest"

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

// IsOfficialOwner reports whether owner is on the skills.sh official list (same cache as discover).
func IsOfficialOwner(ctx context.Context, env Env, owner string) (bool, error) {
	owners, err := officialOwners(ctx, env)
	if err != nil {
		return false, err
	}
	return owners[strings.ToLower(owner)], nil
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
	Irrelevant int // skills_irrelevant
}

// Skills searches skills.sh for the first three toolchain/pack terms, keeps hits from official
// owners, audits the best candidates in rank order (at most maxAudits) and returns at most 5.
// A candidate is located the way `efk kit add` locates it: ResolveSkill over the SKILL.md files of
// its repo's HEAD codeload archive, which is requested at most once per repo and run and cached
// 24 h per repo. It is kept only if it resolves, passes the static scan and is anchored on a term;
// one whose archive was not fetched or read, or that ResolveSkill does not find (missing, or
// only under deprecated/), counts as Unresolved. A kept Rec records the winning directory in dir.
// Before any fetch a candidate whose name and skill id hold no toolchain or pack term (intent
// terms do not count; go, next and actions do, this being a name) counts as Irrelevant and its
// repo is never requested; so does one that passes the scan but is not anchored. Irrelevant
// candidates do not use up the maxAudits budget; candidates left when a cap is reached are not
// counted.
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
	var anchorTerms []string
	for _, t := range terms {
		if t.Class == classToolchain || t.Class == classPack {
			anchorTerms = append(anchorTerms, t.Text)
		}
	}
	repos := map[string]*repoSkills{} // this run's archive reads, by lowercase owner/repo
	audited := 0
	for _, r := range list {
		if len(res.Recs) >= capPerKind || audited >= maxAudits {
			break
		}
		if len(termHits(anchorTerms, r.Name+" "+r.skillID)) == 0 {
			res.Irrelevant++
			continue
		}
		audited++
		ar, dir, desc := auditSkill(ctx, env, repos, r)
		switch ar {
		case auditOK:
			matched, hits, anchored := scoreFields(terms, r.Name+" "+r.skillID, desc)
			if !anchored {
				res.Irrelevant++
				continue
			}
			r.Hits = hits
			r.Why = skillWhy(r, matched)
			r.dir = dir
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
		Install: strp("efk kit add skill:" + h.Source + "/" + h.SkillID),
		Source:  "skills.sh:" + h.Source + "/" + h.SkillID,
		Hits:    hits, Installs: h.Installs, Type: "skill", Trust: "official",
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

// repoSkills is what discover keeps of a repo's HEAD archive: the bodies of its SKILL.md files by
// path, or that the archive is over a size cap. It is also the JSON of the repo's cache file.
type repoSkills struct {
	TooLarge bool              `json:"too_large"`
	SkillMD  map[string]string `json:"skill_md"`
}

// skillRepoRe is the shape of a skills.sh source, <owner>/<repo>, as `efk kit add` accepts it.
var skillRepoRe = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)

// skillFiles returns the SKILL.md files of repo, "<owner>/<repo>", or nil when they cannot be had:
// a malformed name, or an archive that was not fetched or read. It asks, in order: seen, this
// run's memo keyed by the lowercase repo (so a repo costs at most one request per run, a failed
// one too); the 24 h cache file skills-repo-<16 hex digits of sha256 of the key>.json; the
// codeload archive of HEAD through Env.Archive, read under readArchive's caps. A repo over a cap
// is cached as too large; network, HTTP and gzip/tar errors are not cached.
func skillFiles(ctx context.Context, env Env, seen map[string]*repoSkills, repo string) *repoSkills {
	key := strings.ToLower(repo)
	if rs, ok := seen[key]; ok {
		return rs
	}
	rs := loadSkillFiles(ctx, env, repo, key)
	seen[key] = rs
	return rs
}

func loadSkillFiles(ctx context.Context, env Env, repo, key string) *repoSkills {
	if !skillRepoRe.MatchString(repo) {
		return nil
	}
	sum := sha256.Sum256([]byte(key))
	cache := "skills-repo-" + hex.EncodeToString(sum[:8]) + ".json"
	if b, ok := env.cached(cache); ok {
		var rs repoSkills
		if json.Unmarshal(b, &rs) == nil {
			return &rs
		}
	}
	a, err := fetchArchive(ctx, env, codeloadURL(repo, "HEAD"), repo)
	rs := &repoSkills{SkillMD: map[string]string{}}
	switch {
	case errors.Is(err, errArchiveTooLarge):
		rs.TooLarge = true
	case err != nil:
		return nil
	default:
		for p, f := range a.files {
			if path.Base(p) == "SKILL.md" {
				rs.SkillMD[p] = string(f.Data)
			}
		}
	}
	enc, _ := json.Marshal(rs)
	env.store(cache, enc)
	return rs
}

// auditSkill locates r in its repo's SKILL.md files (skillFiles) with ResolveSkill, the rule
// `efk kit add` uses, and scans the winning SKILL.md with kit.ScanSkillText (`kit add` audits the
// whole skill directory with kit.AuditSkill). It returns the verdict, the winning directory and
// the SKILL.md description. A repo whose archive was not fetched or read or is over a size
// cap, and a skill ResolveSkill does not find (missing, or only under deprecated/), are
// auditUnresolved.
func auditSkill(ctx context.Context, env Env, seen map[string]*repoSkills, r Rec) (auditResult, string, string) {
	rs := skillFiles(ctx, env, seen, r.repo)
	if rs == nil || rs.TooLarge {
		return auditUnresolved, "", ""
	}
	files := fstest.MapFS{}
	for p, body := range rs.SkillMD {
		if fs.ValidPath(p) { // a damaged cache file can hold keys like "a//b"; fs.WalkDir over them never ends
			files[p] = &fstest.MapFile{Data: []byte(body)}
		}
	}
	dir, err := ResolveSkill(files, r.skillID)
	if err != nil {
		return auditUnresolved, "", ""
	}
	b, err := fs.ReadFile(files, joinDir(dir, "SKILL.md"))
	if err != nil {
		return auditUnresolved, "", ""
	}
	body := string(b)
	if len(kit.ScanSkillText(body)) > 0 {
		return auditFailed, dir, ""
	}
	_, desc := kit.Frontmatter(body)
	return auditOK, dir, desc
}

func strp(s string) *string { return &s }
