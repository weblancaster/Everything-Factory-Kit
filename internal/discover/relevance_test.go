package discover

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const rawBase = "https://raw.githubusercontent.com/"

func skillMD(name, desc string) string {
	return "---\nname: " + name + "\ndescription: " + desc + "\n---\n# " + name + "\n"
}

func searchJSON(hits ...string) string { return `{"skills":[` + strings.Join(hits, ",") + `]}` }

func hit(source, id string, installs int) string { return hitNamed(source, id, id, installs) }

// hitNamed is a skills.sh search hit whose display name differs from its skillId.
func hitNamed(source, id, name string, installs int) string {
	return fmt.Sprintf(`{"id":"%s/%s","source":"%s","skillId":"%s","name":"%s","installs":%d}`, source, id, source, id, name, installs)
}

func repoWith(t *testing.T, files ...string) string {
	t.Helper()
	d := t.TempDir()
	for _, f := range files {
		p := filepath.Join(d, f)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return d
}

func readme(lines ...string) string {
	return "## Official Servers\n" + strings.Join(lines, "\n") + "\n## Next\n"
}

func TestClassifiedGoSDLC(t *testing.T) {
	d := repoWith(t, "go.mod")
	got := Classified(intentFor([]string{"sdlc"}, "ship reviewed Go changes weekly"), d)
	want := "go:toolchain,golang:toolchain,code review:pack,testing:pack,git:pack,ship:intent,reviewed:intent,changes:intent,weekly:intent"
	var parts []string
	for _, x := range got {
		parts = append(parts, x.Text+":"+x.Class)
	}
	if strings.Join(parts, ",") != want {
		t.Fatal(parts)
	}
}

func TestSkillsRequireToolchain(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{
		skillsOfficialURL:      fixture(t, "official.html"),
		skillsSearchURL + "go": searchJSON(hit("anthropics/skills", "docx", 220042), hit("anthropics/skills", "golang-testing", 100)),
	}}
	arcs := &fakeArchives{pages: map[string][]byte{headURL("anthropics/skills"): repoTar(t, map[string]string{
		"skills/docx/SKILL.md":           skillMD("docx", "Word documents"),
		"skills/golang-testing/SKILL.md": skillMD("golang-testing", "Go tests"),
	})}}
	terms := Classified(intentFor(nil), repoWith(t, "go.mod"))
	res := Skills(context.Background(), terms, skillEnv(t, f, arcs))
	if len(res.Recs) != 1 || res.Recs[0].Name != "golang-testing" {
		t.Fatalf("%+v", res)
	}
}

func TestSkillDescriptionMatch(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{
		skillsOfficialURL:      fixture(t, "official.html"),
		skillsSearchURL + "go": searchJSON(hit("anthropics/skills", "lint-helper", 5), hit("github/x", "helper", 9)),
	}}
	arcs := &fakeArchives{pages: map[string][]byte{
		headURL("anthropics/skills"): repoTar(t, map[string]string{"skills/lint-helper/SKILL.md": skillMD("lint-helper", "Lints golang code")}),
		headURL("github/x"):          repoTar(t, map[string]string{"skills/helper/SKILL.md": skillMD("helper", "Helps with docs")}),
	}}
	terms := Classified(intentFor(nil), repoWith(t, "go.mod", ".github/workflows/ci.yml"))
	res := Skills(context.Background(), terms, skillEnv(t, f, arcs))
	if len(res.Recs) != 1 || res.Recs[0].Name != "lint-helper" || !strings.Contains(res.Recs[0].Why, "matches: golang") {
		t.Fatalf("%+v", res)
	}
}

func TestMCPRequiresToolchain(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{mcpREADME: readme(
		"- **[MailSandbox](https://a.example)** — email testing tool",
		"- **[GoDoc](https://b.example)** — search golang docs")}}
	terms := Classified(intentFor([]string{"sdlc"}), repoWith(t, "go.mod"))
	recs, _ := MCP(context.Background(), terms, Env{Src: f})
	if len(recs) != 1 || recs[0].Name != "GoDoc" {
		t.Fatalf("%+v", recs)
	}
}

func TestMCPPackAnchorWithoutToolchain(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{mcpREADME: readme(
		"- **[Buffer](https://a.example)** — schedule social media posts",
		"- **[Weather](https://b.example)** — forecasts")}}
	terms := Classified(intentFor([]string{"marketing"}), t.TempDir())
	recs, _ := MCP(context.Background(), terms, Env{Src: f})
	if len(recs) != 1 || recs[0].Name != "Buffer" {
		t.Fatalf("%+v", recs)
	}
}

func TestIntentOnlyDropped(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{mcpREADME: readme("- **[Cron](https://a.example)** — runs weekly jobs")}}
	terms := Classified(intentFor([]string{"sdlc"}, "ship weekly"), repoWith(t, "go.mod"))
	if recs, _ := MCP(context.Background(), terms, Env{Src: f}); len(recs) != 0 {
		t.Fatalf("%+v", recs)
	}
}

func TestAmbiguousWordsNameOnly(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{mcpREADME: readme(
		"- **[Foo](https://a.example)** — ready to go",
		"- **[Go Tools](https://b.example)** — x")}}
	terms := Classified(intentFor(nil), repoWith(t, "go.mod"))
	recs, _ := MCP(context.Background(), terms, Env{Src: f})
	if len(recs) != 1 || recs[0].Name != "Go Tools" {
		t.Fatalf("%+v", recs)
	}
}

func TestScore(t *testing.T) {
	a := []Term{{"go", classToolchain}, {"golang", classToolchain}, {"testing", classPack}, {"git", classPack}, {"weekly", classIntent}}
	b := []Term{{"testing", classPack}, {"weekly", classIntent}}
	for _, c := range []struct {
		terms  []Term
		text   string
		m      string
		hits   int
		anchor bool
	}{
		{a, "golang docs", "golang", 3, true},
		{a, "testing git", "testing git", 4, false},
		{a, "weekly", "weekly", 1, false},
		{a, "go golang weekly", "go golang weekly", 7, true},
		{b, "testing", "testing", 2, true},
		{b, "weekly", "weekly", 1, false},
	} {
		m, h, an := score(c.terms, c.text)
		if strings.Join(m, " ") != c.m || h != c.hits || an != c.anchor {
			t.Errorf("%q: %v %d %v", c.text, m, h, an)
		}
	}
}

func TestCatalogueToolchainFilter(t *testing.T) {
	ids := func(root string) string {
		res := Run(context.Background(), intentFor([]string{"sdlc"}), root, skillEnv(t, &fakeSrc{fail: true}, nil), nil)
		var o []string
		for _, r := range res.Recommendations {
			if r.Kind == "catalogue" {
				o = append(o, r.ID)
			}
		}
		return "," + strings.Join(o, ",") + ","
	}
	g, js, none := ids(repoWith(t, "go.mod")), ids(repoWith(t, "package.json")), ids(t.TempDir())
	has := func(s, id string) bool { return strings.Contains(s, ","+id+",") }
	if has(g, "eslint") || !has(g, "go-test") || !has(js, "eslint") || has(js, "go-test") || !has(none, "eslint") || !has(none, "go-test") {
		t.Fatal(g, js, none)
	}
}

func TestNoFiller(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{
		skillsOfficialURL: fixture(t, "official.html"),
		mcpREADME:         readme("- **[Weather](https://b.example)** — forecasts"),
	}}
	res := Run(context.Background(), intentFor([]string{"marketing"}), repoWith(t, "go.mod"), skillEnv(t, f, nil), nil)
	for _, r := range res.Recommendations {
		if r.Kind == "skill" || r.Kind == "mcp" {
			t.Fatalf("%+v", r)
		}
	}
}

func TestSkillFetchCap(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{skillsOfficialURL: fixture(t, "official.html")}}
	arcs := &fakeArchives{pages: map[string][]byte{}}
	var hs []string
	for i := 0; i < 20; i++ {
		id, repo := fmt.Sprintf("s%02d", i), fmt.Sprintf("anthropics/r%02d", i)
		hs = append(hs, hit(repo, id, 100-i))
		arcs.pages[headURL(repo)] = repoTar(t, map[string]string{"skills/" + id + "/SKILL.md": skillMD(id, "unrelated")})
	}
	f.pages[skillsSearchURL+"go"] = searchJSON(hs...)
	res := Skills(context.Background(), Classified(intentFor(nil), repoWith(t, "go.mod")), skillEnv(t, f, arcs))
	if len(res.Recs) != 0 {
		t.Fatalf("%+v", res)
	}
	if n := arcs.total(); n > 15 {
		t.Fatalf("%d archive requests for 20 repos, want at most 15", n)
	}
}
