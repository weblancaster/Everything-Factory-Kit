package plan

import (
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
