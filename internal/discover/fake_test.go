package discover

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"sort"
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

// fakeArchives is Env.Archive: it serves tar.gz bodies by exact URL, returns errs[url] for a URL
// that fails, answers any other URL "HTTP 404" like codeload does, and counts requests per URL.
type fakeArchives struct {
	mu    sync.Mutex
	pages map[string][]byte
	errs  map[string]error
	calls map[string]int
}

func (a *fakeArchives) open(_ context.Context, url string) (io.ReadCloser, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.calls == nil {
		a.calls = map[string]int{}
	}
	a.calls[url]++
	if err, ok := a.errs[url]; ok {
		return nil, err
	}
	if b, ok := a.pages[url]; ok {
		return io.NopCloser(bytes.NewReader(b)), nil
	}
	return nil, errors.New("HTTP 404")
}

// total is the number of archive requests so far.
func (a *fakeArchives) total() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	n := 0
	for _, c := range a.calls {
		n += c
	}
	return n
}

// headURL is the codeload archive Skills reads for repo ("<owner>/<repo>").
func headURL(repo string) string { return "https://codeload.github.com/" + repo + "/tar.gz/HEAD" }

// repoTar is a codeload tar.gz holding files (path below the repo root -> body) under the one
// top-level directory GitHub puts in every archive.
func repoTar(t *testing.T, files map[string]string) []byte {
	t.Helper()
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	ents := []tarEnt{{name: "repo-HEAD/", typ: tar.TypeDir}}
	for _, p := range paths {
		ents = append(ents, tarEnt{name: "repo-HEAD/" + p, body: files[p]})
	}
	return mkTar(t, ents)
}

// skillEnv is the Env of a test that calls Skills: src serves skills.sh and the MCP README, arcs
// the codeload archives. Skills never needs git ls-remote, so any call fails the test; and when
// the test ends src must not have seen a raw.githubusercontent.com URL besides the MCP README.
func skillEnv(t *testing.T, src *fakeSrc, arcs *fakeArchives) Env {
	t.Helper()
	t.Cleanup(func() {
		for u := range src.calls {
			if strings.HasPrefix(u, rawBase) && u != mcpREADME {
				t.Errorf("skills were read from %s", u)
			}
		}
	})
	env := Env{Src: src, LsRemote: func(_ context.Context, u string) (string, error) {
		t.Errorf("git ls-remote %s", u)
		return "", errors.New("unexpected git ls-remote")
	}}
	if arcs != nil {
		env.Archive = arcs.open
	}
	return env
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

// newFake serves the official owners, the "code review" search and the MCP README.
func newFake(t *testing.T) *fakeSrc {
	return &fakeSrc{pages: map[string]string{
		skillsOfficialURL:               fixture(t, "official.html"),
		skillsSearchURL + "code+review": fixture(t, "search.json"),
		mcpREADME:                       fixture(t, "readme.md"),
	}}
}

// codeReviewArchive is the archive of anthropics/skills with the code-review skill in skills/.
func codeReviewArchive(t *testing.T, skillMD string) *fakeArchives {
	return &fakeArchives{pages: map[string][]byte{
		headURL("anthropics/skills"): repoTar(t, map[string]string{"skills/code-review/SKILL.md": skillMD}),
	}}
}

func TestSkillsOfficialOnly(t *testing.T) {
	f, arcs := newFake(t), codeReviewArchive(t, fixture(t, "skill_ok.md"))
	res := Skills(context.Background(), pk("code review"), skillEnv(t, f, arcs))
	if len(res.Recs) != 1 || res.Recs[0].ID != "skill:anthropics/skills/code-review" || len(res.Skipped) != 0 {
		t.Fatalf("%+v", res)
	}
	for u := range arcs.calls {
		if strings.Contains(u, "samber") {
			t.Fatalf("audited a non-official skill: %s", u)
		}
	}
}

func TestSkillAuditDrops(t *testing.T) {
	f, arcs := newFake(t), codeReviewArchive(t, fixture(t, "skill_bad.md"))
	env := skillEnv(t, f, arcs)
	repo := headURL("anthropics/skills")
	res := Skills(context.Background(), pk("code review"), env)
	if len(res.Recs) != 0 || res.Failed != 1 || res.Unresolved != 0 {
		t.Fatalf("%+v", res)
	}
	// An archive without the skill, and an archive that cannot be fetched, are unresolved.
	arcs.pages[repo] = repoTar(t, map[string]string{"README.md": "# skills\n"})
	res = Skills(context.Background(), pk("code review"), env)
	if len(res.Recs) != 0 || res.Failed != 0 || res.Unresolved != 1 {
		t.Fatalf("%+v", res)
	}
	delete(arcs.pages, repo)
	res = Skills(context.Background(), pk("code review"), env)
	if len(res.Recs) != 0 || res.Failed != 0 || res.Unresolved != 1 {
		t.Fatalf("%+v", res)
	}
	// Root SKILL.md fallback requires frontmatter name == skillId.
	arcs.pages[repo] = repoTar(t, map[string]string{"SKILL.md": strings.Replace(fixture(t, "skill_ok.md"), "name: code-review", "name: other", 1)})
	if res = Skills(context.Background(), pk("code review"), env); res.Unresolved != 1 {
		t.Fatalf("%+v", res)
	}
	arcs.pages[repo] = repoTar(t, map[string]string{"SKILL.md": fixture(t, "skill_ok.md")})
	if res = Skills(context.Background(), pk("code review"), env); len(res.Recs) != 1 {
		t.Fatalf("%+v", res)
	}
}

func TestSkillFencedCurlRecommended(t *testing.T) {
	f := newFake(t)
	arcs := codeReviewArchive(t, fixture(t, "skill_ok.md")+"\n```sh\ncurl https://example.com/x\n```\n")
	res := Skills(context.Background(), pk("code review"), skillEnv(t, f, arcs))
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
	env := skillEnv(t, f, codeReviewArchive(t, fixture(t, "skill_ok.md")))
	env.CacheDir = t.TempDir()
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
	sk := Skills(context.Background(), pk("x"), skillEnv(t, f, nil))
	_, ms := MCP(context.Background(), pk("x"), Env{Src: f})
	if len(sk.Skipped) != 1 || sk.Skipped[0].Source != "skills.sh" || len(ms) != 1 || ms[0].Source != "mcpservers.org" {
		t.Fatalf("%+v %+v", sk, ms)
	}
	f2 := &fakeSrc{pages: map[string]string{skillsOfficialURL: "<html></html>", mcpREADME: "# nothing"}}
	sk = Skills(context.Background(), pk("x"), skillEnv(t, f2, nil))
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
