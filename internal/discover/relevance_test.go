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
		skillsSearchURL + "go": searchJSON(hit("anthropics/skills", "testing-helper", 5), hit("github/x", "git-helper", 9)),
	}}
	arcs := &fakeArchives{pages: map[string][]byte{
		headURL("anthropics/skills"): repoTar(t, map[string]string{"skills/testing-helper/SKILL.md": skillMD("testing-helper", "Lints golang code")}),
		headURL("github/x"):          repoTar(t, map[string]string{"skills/git-helper/SKILL.md": skillMD("git-helper", "Helps with docs")}),
	}}
	terms := Classified(intentFor([]string{"sdlc"}), repoWith(t, "go.mod", ".github/workflows/ci.yml"))
	res := Skills(context.Background(), terms, skillEnv(t, f, arcs))
	if len(res.Recs) != 1 || res.Recs[0].Name != "testing-helper" || !strings.Contains(res.Recs[0].Why, "matches: golang") || res.Irrelevant != 1 {
		t.Fatalf("%+v", res)
	}
}

func TestSkillsIrrelevantNotFetched(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{
		skillsOfficialURL:      fixture(t, "official.html"),
		skillsSearchURL + "go": searchJSON(hit("anthropics/skills", "design-md", 50), hit("github/shop", "shopify-use-shopify-cli", 40), hit("anthropics/skills", "golang-testing", 10)),
	}}
	arcs := &fakeArchives{pages: map[string][]byte{
		headURL("anthropics/skills"): repoTar(t, map[string]string{
			"skills/design-md/SKILL.md":      skillMD("design-md", "Design"),
			"skills/golang-testing/SKILL.md": skillMD("golang-testing", "Go tests"),
		}),
	}}
	terms := Classified(intentFor([]string{"sdlc"}, "Ship a small Go CLI"), repoWith(t, "go.mod"))
	res := Skills(context.Background(), terms, skillEnv(t, f, arcs))
	if len(res.Recs) != 1 || res.Recs[0].Name != "golang-testing" || res.Irrelevant != 2 || res.Unresolved != 0 || res.Failed != 0 {
		t.Fatalf("%+v", res)
	}
	if arcs.total() != 1 || arcs.calls[headURL("github/shop")] != 0 {
		t.Fatalf("archive requests: %v", arcs.calls)
	}
}

func TestSkillsUnanchoredIrrelevant(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{
		skillsOfficialURL:      fixture(t, "official.html"),
		skillsSearchURL + "go": searchJSON(hit("anthropics/skills", "code-review", 50)),
	}}
	arcs := codeReviewArchive(t, skillMD("code-review", "Reviews changes"))
	terms := Classified(intentFor([]string{"sdlc"}), repoWith(t, "go.mod"))
	res := Skills(context.Background(), terms, skillEnv(t, f, arcs))
	if len(res.Recs) != 0 || res.Irrelevant != 1 || arcs.total() != 1 {
		t.Fatalf("%+v %v", res, arcs.calls)
	}
}

func TestEvidenceGoIntent(t *testing.T) {
	const stitch, shop = "google-labs-code/stitch-skills", "shopify/shopify-ai-toolkit"
	in := intentFor([]string{"sdlc"}, "Ship a small Go CLI that converts CSV to JSON", "Keep it tested and documented")
	evidence := searchJSON(
		hit("vercel-labs/agent-skills", "vercel-react-best-practices", 900),
		hit(stitch, "design-md", 800), hit(stitch, "enhance-prompt", 700), hit(stitch, "stitch-loop", 600),
		hit(stitch, "shadcn-ui", 500), hitNamed(stitch, "reactcomponents", "react:components", 400),
		hit(shop, "shopify-use-shopify-cli", 300))
	pages := func(extra ...string) map[string]string {
		all := evidence
		if len(extra) > 0 {
			all = searchJSON(append([]string{extra[0]}, evidence[len(`{"skills":[`):len(evidence)-2])...)
		}
		return map[string]string{
			skillsOfficialURL:               `<a href="/vercel-labs">v</a><a href="/google-labs-code">g</a><a href="/shopify">s</a><a href="/anthropics">a</a>`,
			skillsSearchURL + "go":          all,
			skillsSearchURL + "golang":      all,
			skillsSearchURL + "code+review": all,
		}
	}
	archives := func() *fakeArchives {
		return &fakeArchives{pages: map[string][]byte{
			headURL("vercel-labs/agent-skills"): repoTar(t, map[string]string{"skills/react-best-practices/SKILL.md": skillMD("vercel-react-best-practices", "React")}),
			headURL(stitch): repoTar(t, map[string]string{
				"plugins/stitch-utilities/skills/design-md/SKILL.md":      skillMD("design-md", "Design"),
				"plugins/stitch-utilities/skills/enhance-prompt/SKILL.md": skillMD("enhance-prompt", "Prompt"),
				"plugins/stitch-utilities/skills/stitch-loop/SKILL.md":    skillMD("stitch-loop", "Loop"),
				"plugins/stitch-build/skills/shadcn-ui/SKILL.md":          skillMD("shadcn-ui", "UI"),
				"plugins/stitch-build/skills/react-components/SKILL.md":   skillMD("stitch::react-components", "React"),
			}),
			headURL(shop):                repoTar(t, map[string]string{"deprecated/shopify-use-shopify-cli/SKILL.md": skillMD("shopify-use-shopify-cli", "CLI")}),
			headURL("anthropics/skills"): repoTar(t, map[string]string{"plugins/go/skills/golang-testing/SKILL.md": skillMD("golang-testing", "Go tests")}),
		}}
	}
	root := repoWith(t, "go.mod")

	arcs := archives()
	res := Run(context.Background(), in, root, skillEnv(t, &fakeSrc{pages: pages()}, arcs), nil)
	for _, r := range res.Recommendations {
		if r.Kind == "skill" {
			t.Fatalf("recommended %+v", r)
		}
	}
	const want = "skills: none suggested; not relevant to this repo (go, golang): 7; not found in their repo or not fetched: 0; failed the audit: 0"
	if res.SkillsIrrelevant != 7 || res.AuditUnresolved != 0 || res.AuditFailed != 0 || arcs.total() != 0 || res.SkillsLine() != want {
		t.Fatalf("%+v %v\n%s", res, arcs.calls, res.SkillsLine())
	}

	arcs = archives()
	res = Run(context.Background(), in, root, skillEnv(t, &fakeSrc{pages: pages(hit("anthropics/skills", "golang-testing", 10))}, arcs), nil)
	n := 0
	for _, r := range res.Recommendations {
		if r.ID == "skill:anthropics/skills/golang-testing" {
			n++
		}
	}
	if n != 1 || !strings.HasPrefix(res.SkillsLine(), "skills: 1 suggested;") {
		t.Fatalf("%d %q", n, res.SkillsLine())
	}
}

func TestSkillsLine(t *testing.T) {
	for _, terms := range [][]Term{nil, {{"weekly", classIntent}}} {
		if got := (Result{anchors: nil, Terms: termTexts(terms)}).SkillsLine(); got != "" {
			t.Errorf("%q", got)
		}
	}
	skipped := Result{anchors: []string{"go"}, Skipped: []Skip{{skillsSourceID, "offline"}}}
	if got := skipped.SkillsLine(); got != "" {
		t.Errorf("%q", got)
	}
	skipped.SkillsIrrelevant = 1
	if skipped.SkillsLine() == "" {
		t.Error("skip with counts hides the line")
	}
	f := &fakeSrc{pages: map[string]string{skillsOfficialURL: fixture(t, "official.html"),
		skillsSearchURL + "content": `{"skills":[]}`, skillsSearchURL + "social+media": `{"skills":[]}`, skillsSearchURL + "seo": `{"skills":[]}`}}
	res := Run(context.Background(), intentFor([]string{"marketing"}), t.TempDir(), skillEnv(t, f, nil), nil)
	want := "skills: none suggested; not relevant to this repo (content, social media, seo): 0; not found in their repo or not fetched: 0; failed the audit: 0"
	if got := res.SkillsLine(); got != want {
		t.Errorf("%q", got)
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
		{pk("code review", "social media"), "code-review", "code review", 2, true},
		{pk("code review", "social media"), "social_media tools", "social media", 2, true},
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
		id, repo := fmt.Sprintf("testing-s%02d", i), fmt.Sprintf("anthropics/r%02d", i)
		hs = append(hs, hit(repo, id, 100-i))
		arcs.pages[headURL(repo)] = repoTar(t, map[string]string{"skills/" + id + "/SKILL.md": skillMD(id, "unrelated")})
	}
	f.pages[skillsSearchURL+"go"] = searchJSON(hs...)
	res := Skills(context.Background(), Classified(intentFor([]string{"sdlc"}), repoWith(t, "go.mod")), skillEnv(t, f, arcs))
	if len(res.Recs) != 0 || res.Irrelevant != 15 {
		t.Fatalf("%+v", res)
	}
	if n := arcs.total(); n > 15 {
		t.Fatalf("%d archive requests for 20 repos, want at most 15", n)
	}
}
