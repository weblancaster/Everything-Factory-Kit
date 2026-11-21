package plan

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestParseMarkdown(t *testing.T) {
	md := "# Ship login\n\ntier: reviewed\n\n## t1: Add form\nrole: designer\nBuild the form.\n\n## Wire API\nCall /login.\n"
	p, err := Parse("plans/Ship Login.md", []byte(md), "engineer")
	if err != nil {
		t.Fatal(err)
	}
	if p.ID != "ship-login" || p.Tier != "REVIEWED" || len(p.Tasks) != 2 {
		t.Fatalf("%+v", p)
	}
	if a := p.Tasks[0]; a.ID != "t1" || a.Role != "designer" || a.Description != "Add form\nBuild the form." {
		t.Fatalf("%+v", a)
	}
	if b := p.Tasks[1]; b.ID != "wire-api" || b.Role != "engineer" || !strings.Contains(b.Description, "Call /login.") {
		t.Fatalf("%+v", b)
	}
	if tk, ok := p.Find("wire-api"); !ok || tk.ID != "wire-api" {
		t.Fatal(tk)
	}
}

func TestParseYAML(t *testing.T) {
	p, err := Parse("x.yaml", []byte("id: p1\ntasks:\n  - {id: a, description: do a}\n"), "eng")
	if err != nil || p.ID != "p1" || p.Tier != "AUTO" || p.Tasks[0].Role != "eng" {
		t.Fatal(p, err)
	}
}

func TestParseRejects(t *testing.T) {
	for name, body := range map[string]string{
		"empty.md":   "# nothing\n",
		"dup.md":     "## a: x\n## a: y\n",
		"tier.md":    "tier: maybe\n## a\n",
		"bad.yaml":   "id: [\n",
		"badid.yaml": "id: \"a b\"\ntasks: [{id: x}]\n",
	} {
		if _, err := Parse(name, []byte(body), "eng"); err == nil || !strings.Contains(err.Error(), "PLAN_INVALID") {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := Parse("a.md", []byte("## a\n"), ""); err == nil {
		t.Error("no role accepted")
	}
}

func TestDependsOnParseAndRules(t *testing.T) {
	p, err := Parse("x.yaml", []byte("id: p\ntasks:\n  - {id: a, description: a}\n  - {id: b, description: b, depends_on: [a, p.a, other.z]}\n"), "eng")
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(p.FullDeps(p.Tasks[1]), ","); got != "p.a,other.z" {
		t.Fatalf("%q", got)
	}
	for name, body := range map[string]string{
		"self":    "id: p\ntasks:\n  - {id: a, description: a, depends_on: [a]}\n",
		"unknown": "id: p\ntasks:\n  - {id: a, description: a, depends_on: [nope]}\n",
		"cycle":   "id: p\ntasks:\n  - {id: a, description: a, depends_on: [b]}\n  - {id: b, description: b, depends_on: [a]}\n",
	} {
		if _, err := Parse(name+".yaml", []byte(body), "eng"); err == nil || !strings.Contains(err.Error(), "PLAN_INVALID") {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// AC-T1: the markdown depends_on line parses whether it sits before or after role:.
func TestMarkdownDependsOnEitherOrder(t *testing.T) {
	for name, lines := range map[string]string{
		"depends then role": "depends_on: a, other.b\nrole: eng\n",
		"role then depends": "role: eng\ndepends_on: a, other.b\n",
	} {
		p, err := Parse("x.md", []byte("id: p\n## a: first\n## b: second\n"+lines), "eng")
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := p.Tasks[1].DependsOn; !slices.Equal(got, []string{"a", "other.b"}) {
			t.Errorf("%s: DependsOn = %v", name, got)
		}
		if got := p.Tasks[1].Role; got != "eng" {
			t.Errorf("%s: role = %q", name, got)
		}
	}
}

// AC-T2: a plan without dependencies marshals without a depends_on key, so plan hashes are unchanged.
func TestNoDependsOnKeyWithoutDeps(t *testing.T) {
	p, err := Parse("x.md", []byte("id: p\n## a: first\n## b: second\n"), "eng")
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "depends_on") {
		t.Fatalf("depends_on in %s", b)
	}
}

func TestMarkdownTitle(t *testing.T) {
	p, err := Parse("x.md", []byte("# Ship the thing\nid: x\n## a: do it\nrole: engineer\nbody\n"), "engineer")
	if err != nil || p.Title != "Ship the thing" || strings.Contains(p.Context, "Ship") {
		t.Fatalf("%v %+v", err, p)
	}
}

func TestProseDependencyNeedsDependsOnLine(t *testing.T) {
	cases := map[string]struct {
		md string
		ok bool
	}{
		"prose only":  {"id: p\n## board-flag: Flag\nflag\n## cli-verb: Verb\nDepends on board-flag.\n", false},
		"with line":   {"id: p\n## board-flag: Flag\nflag\n## cli-verb: Verb\ndepends_on: board-flag\nDepends on board-flag.\n", true},
		"non-task":    {"id: p\n## a: A\nDepends on the weather.\n## b: B\nb\n", true},
		"case-insens": {"id: p\n## a: A\na\n## b: B\nit DEPENDS ON a here\n", false},
	}
	for name, c := range cases {
		_, err := Parse("p.md", []byte(c.md), "eng")
		if c.ok && err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if !c.ok && (err == nil || !strings.Contains(err.Error(), "PLAN_INVALID") || !strings.Contains(err.Error(), "depends_on")) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
