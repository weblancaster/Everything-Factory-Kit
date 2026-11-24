package discover

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// `efk discover` (Skills) and `efk kit add` (FetchSkill) must find a skill in the same place. Each
// subtest serves one repo layout from one archive to both and compares them. A skill both find has
// the same directory and passes the kit audit; one neither finds (only under deprecated/, or named
// differently) is unresolved for discover and KIT_FETCH_FAILED for kit add.
func TestLayoutsAgree(t *testing.T) {
	const sha = "0123456789abcdef0123456789abcdef01234567"
	cases := []struct {
		name            string
		owner, repo, id string
		hitName, term   string            // the skills.sh name, and a toolchain term found in it
		files           map[string]string // the archive, by path below the repo root
		dir             string            // where both find the skill; "" = neither does
		failure         string            // what kit add's message says when neither does
	}{
		{"fixed-path", "anthropics", "skills", "pdf", "pdf", "pdf", map[string]string{
			"skills/pdf/SKILL.md":     skillMD("pdf", "Work with PDF files."),
			"skills/pdf/reference.md": "# Reference\n",
			"skills/docx/SKILL.md":    skillMD("docx", "Work with Word documents."),
			"README.md":               "# skills\n",
		}, "skills/pdf", ""},
		{"renamed-directory", "vercel-labs", "agent-skills", "vercel-react-best-practices", "vercel-react-best-practices", "react", map[string]string{
			"skills/react-best-practices/SKILL.md":  skillMD("vercel-react-best-practices", "React performance guidance."),
			"skills/react-best-practices/rules.md":  "# Rules\n",
			"skills/web-design-guidelines/SKILL.md": skillMD("web-design-guidelines", "Review UI code."),
		}, "skills/react-best-practices", ""},
		{"plugins", "google-labs-code", "stitch-skills", "design-md", "design-md", "design", map[string]string{
			"plugins/stitch-utilities/skills/design-md/SKILL.md":      skillMD("design-md", "Document a design system."),
			"plugins/stitch-utilities/skills/enhance-prompt/SKILL.md": skillMD("enhance-prompt", "Sharpen a prompt."),
			"plugins/stitch-build/skills/shadcn-ui/SKILL.md":          skillMD("shadcn-ui", "Build with shadcn/ui."),
		}, "plugins/stitch-utilities/skills/design-md", ""},
		{"deprecated", "shopify", "shopify-ai-toolkit", "shopify-use-shopify-cli", "shopify-use-shopify-cli", "shopify", map[string]string{
			"deprecated/shopify-use-shopify-cli/SKILL.md": skillMD("shopify-use-shopify-cli", "Use the Shopify CLI."),
			"skills/shopify-admin/SKILL.md":               skillMD("shopify-admin", "Query the Admin API."),
		}, "", "deprecated/"},
		{"missing", "google-labs-code", "stitch-skills", "reactcomponents", "react:components", "react", map[string]string{
			"plugins/stitch-build/skills/react-components/SKILL.md": skillMD("stitch::react-components", "Turn screens into React components."),
			"plugins/stitch-utilities/skills/design-md/SKILL.md":    skillMD("design-md", "Document a design system."),
		}, "", "not found"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ctx := context.Background()
			repo := c.owner + "/" + c.repo
			src := &fakeSrc{pages: map[string]string{
				skillsOfficialURL:        `<a href="/` + c.owner + `">` + c.owner + `</a>`,
				skillsSearchURL + c.term: searchJSON(hitNamed(repo, c.id, c.hitName, 100)),
			}}
			arc := repoTar(t, c.files)
			shaURL := "https://codeload.github.com/" + repo + "/tar.gz/" + sha
			arcs := &fakeArchives{pages: map[string][]byte{headURL(repo): arc, shaURL: arc}}
			env := skillEnv(t, src, arcs)

			res := Skills(ctx, tc(c.term), env)
			env.LsRemote = func(context.Context, string) (string, error) { return sha + "\tHEAD\n", nil }
			b, err := FetchSkill(ctx, env, c.owner, c.repo, c.id)

			if arcs.calls[headURL(repo)] != 1 || arcs.calls[shaURL] != 1 || arcs.total() != 2 {
				t.Errorf("archive requests: %v", arcs.calls)
			}
			if c.dir == "" {
				if len(res.Recs) != 0 || res.Failed != 0 || res.Unresolved != 1 {
					t.Fatalf("Skills: %+v", res)
				}
				var e *efkerr.Error
				if !errors.As(err, &e) || e.Code != "KIT_FETCH_FAILED" || !strings.Contains(e.Message, c.failure) {
					t.Fatalf("FetchSkill: %v", err)
				}
				return
			}
			if len(res.Recs) != 1 || res.Recs[0].ID != "skill:"+repo+"/"+c.id || res.Recs[0].Name != c.hitName || res.Failed != 0 || res.Unresolved != 0 {
				t.Fatalf("Skills: %+v", res)
			}
			if err != nil || !b.Audit.Pass {
				t.Fatalf("FetchSkill: %v %+v", err, b.Audit)
			}
			if res.Recs[0].dir != c.dir || b.Dir != c.dir {
				t.Errorf("directory: discover %q, kit add %q, want %q", res.Recs[0].dir, b.Dir, c.dir)
			}
			if want := repo + "@" + sha + ":" + c.dir; b.Source != want {
				t.Errorf("source %q, want %q", b.Source, want)
			}
		})
	}
}
