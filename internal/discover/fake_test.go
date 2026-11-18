package discover

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeSrc serves fixtures by exact URL and counts requests per URL.
type fakeSrc struct {
	mu    sync.Mutex
	pages map[string]string
	fail  bool
	calls map[string]int
}

func (f *fakeSrc) Get(_ context.Context, url string) (int, []byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.calls == nil {
		f.calls = map[string]int{}
	}
	f.calls[url]++
	if f.fail {
		return 0, nil, errors.New("offline")
	}
	if p, ok := f.pages[url]; ok {
		return 200, []byte(p), nil
	}
	return 404, nil, nil
}

func pk(xs ...string) []Term { return mk(classPack, xs) }
func tc(xs ...string) []Term { return mk(classToolchain, xs) }
func mk(c string, xs []string) []Term {
	var o []Term
	for _, x := range xs {
		o = append(o, Term{x, c})
	}
	return o
}

func fixture(t *testing.T, n string) string {
	t.Helper()
	b, err := os.ReadFile("testdata/" + n)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func newFake(t *testing.T) *fakeSrc {
	return &fakeSrc{pages: map[string]string{
		skillsOfficialURL:               fixture(t, "official.html"),
		skillsSearchURL + "code+review": fixture(t, "search.json"),
		mcpREADME:                       fixture(t, "readme.md"),
		"https://raw.githubusercontent.com/anthropics/skills/HEAD/skills/code-review/SKILL.md": fixture(t, "skill_ok.md"),
	}}
}

func TestSkillsOfficialOnly(t *testing.T) {
	f := newFake(t)
	res := Skills(context.Background(), pk("code review"), Env{Src: f})
	if len(res.Recs) != 1 || res.Recs[0].ID != "skill:anthropics/skills/code-review" || len(res.Skipped) != 0 {
		t.Fatalf("%+v", res)
	}
	for u := range f.calls {
		if strings.Contains(u, "samber") {
			t.Fatalf("audited a non-official skill: %s", u)
		}
	}
}

func TestSkillAuditDrops(t *testing.T) {
	f := newFake(t)
	f.pages["https://raw.githubusercontent.com/anthropics/skills/HEAD/skills/code-review/SKILL.md"] = fixture(t, "skill_bad.md")
	res := Skills(context.Background(), pk("code review"), Env{Src: f})
	if len(res.Recs) != 0 || res.Failed != 1 || res.Unresolved != 0 {
		t.Fatalf("%+v", res)
	}
	delete(f.pages, "https://raw.githubusercontent.com/anthropics/skills/HEAD/skills/code-review/SKILL.md")
	res = Skills(context.Background(), pk("code review"), Env{Src: f})
	if len(res.Recs) != 0 || res.Failed != 0 || res.Unresolved != 1 {
		t.Fatalf("%+v", res)
	}
	// Root SKILL.md fallback requires frontmatter name == skillId.
	f.pages["https://raw.githubusercontent.com/anthropics/skills/HEAD/SKILL.md"] = strings.Replace(fixture(t, "skill_ok.md"), "name: code-review", "name: other", 1)
	if res = Skills(context.Background(), pk("code review"), Env{Src: f}); res.Unresolved != 1 {
		t.Fatalf("%+v", res)
	}
	f.pages["https://raw.githubusercontent.com/anthropics/skills/HEAD/SKILL.md"] = fixture(t, "skill_ok.md")
	if res = Skills(context.Background(), pk("code review"), Env{Src: f}); len(res.Recs) != 1 {
		t.Fatalf("%+v", res)
	}
}

func TestSkillFencedCurlRecommended(t *testing.T) {
	f := newFake(t)
	f.pages["https://raw.githubusercontent.com/anthropics/skills/HEAD/skills/code-review/SKILL.md"] =
		fixture(t, "skill_ok.md") + "\n```sh\ncurl https://example.com/x\n```\n"
	res := Skills(context.Background(), pk("code review"), Env{Src: f})
	if len(res.Recs) != 1 || res.Failed != 0 {
		t.Fatalf("%+v", res)
	}
}

func TestParseOwners(t *testing.T) {
	got := strings.Join(parseOwners(fixture(t, "official.html")), ",")
	if got != "anthropics,github,microsoft,vercel-labs" {
		t.Fatal(got)
	}
}

func TestMCPOfficialOnly(t *testing.T) {
	f := newFake(t)
	srv, _ := parseOfficial(fixture(t, "readme.md"))
	if len(srv) != 3 {
		t.Fatalf("%+v", srv)
	}
	want := map[string]string{"GitHub": "GitHub's official server for repos and issues", "Stripe": "Payments API", "Linear": "Issue tracking"}
	for _, s := range srv {
		if want[s.name] != s.desc {
			t.Errorf("%s: %q", s.name, s.desc)
		}
	}
	recs, skip := MCP(context.Background(), tc("github"), Env{Src: f})
	if len(skip) != 0 || len(recs) != 1 || recs[0].ID != "mcp:github" || recs[0].Source != "mcpservers.org:https://github.com/github/github-mcp-server" {
		t.Fatalf("%+v %+v", recs, skip)
	}
}

func TestRankCaps(t *testing.T) {
	var recs []Rec
	for i, id := range []string{"h", "g", "f", "e", "d", "c", "b", "a"} {
		recs = append(recs, Rec{ID: id, Kind: "skill", Hits: 1 + i%2, Installs: i})
	}
	recs = append(recs, Rec{ID: "m", Kind: "mcp", Hits: 1}, Rec{ID: "cat", Kind: "catalogue"})
	got := Rank(recs)
	var ids []string
	for _, r := range got {
		ids = append(ids, r.ID)
	}
	// catalogue first; skills: hits 2 (g,e,c,a by installs desc: a7? see below), then hits 1.
	if strings.Join(ids, ",") != "cat,a,c,e,g,b,m" {
		t.Fatal(ids)
	}
}

func TestCache(t *testing.T) {
	f := newFake(t)
	env := Env{Src: f, CacheDir: t.TempDir()}
	for i := 0; i < 2; i++ {
		Skills(context.Background(), pk("code review"), env)
		MCP(context.Background(), tc("github"), env)
	}
	if f.calls[skillsOfficialURL] != 1 || f.calls[mcpREADME] != 1 {
		t.Fatalf("%v", f.calls)
	}
	// An expired cache refetches.
	env.Now = func() time.Time { return time.Now().Add(25 * time.Hour) }
	MCP(context.Background(), tc("github"), env)
	if f.calls[mcpREADME] != 2 {
		t.Fatalf("%v", f.calls)
	}
}

func TestSkipOnFailure(t *testing.T) {
	f := &fakeSrc{fail: true}
	sk := Skills(context.Background(), pk("x"), Env{Src: f})
	_, ms := MCP(context.Background(), pk("x"), Env{Src: f})
	if len(sk.Skipped) != 1 || sk.Skipped[0].Source != "skills.sh" || len(ms) != 1 || ms[0].Source != "mcpservers.org" {
		t.Fatalf("%+v %+v", sk, ms)
	}
	f2 := &fakeSrc{pages: map[string]string{skillsOfficialURL: "<html></html>", mcpREADME: "# nothing"}}
	sk = Skills(context.Background(), pk("x"), Env{Src: f2})
	if sk.Skipped[0].Reason != "parse: no owners" {
		t.Fatalf("%+v", sk)
	}
}

func TestTermsGoSDLC(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(dir+"/go.mod", []byte("module x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	in := intentFor([]string{"sdlc"}, "ship reviewed Go changes weekly")
	want := []string{"go", "golang", "code review", "testing", "git", "ship", "reviewed", "changes", "weekly"}
	for i := 0; i < 2; i++ {
		got := Terms(in, dir)
		if strings.Join(got, "|") != strings.Join(want, "|") {
			t.Fatalf("%q", got)
		}
	}
}
