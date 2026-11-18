package plan

import (
	"slices"
	"testing"
)

func TestMarkdownContext(t *testing.T) { // AC-1, AC-2
	for _, c := range []struct{ name, md, want string }{
		{"preamble", "# Title\n\nid: p1\ntier: reviewed\n\nShared constraints\n- ids match ^[a-z]+$\n- r1: FIX done\n\nGates: make test\n\n## a: Do\nx\n", "Shared constraints\n- ids match ^[a-z]+$\n\nGates: make test"},
		{"none", "tier: AUTO\n- r1: FIX done\n## a: Do\nx\n", ""},
		{"title-only", "# Title\n\n## a: Do\nx\n", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			p, err := Parse("p.md", []byte(c.md), "engineer")
			if err != nil {
				t.Fatal(err)
			}
			if p.Context != c.want {
				t.Fatalf("context %q, want %q", p.Context, c.want)
			}
			if len(p.Tasks) != 1 || p.Tasks[0].Description != "Do\nx" {
				t.Fatalf("%+v", p.Tasks)
			}
		})
	}
	p, _ := Parse("p.md", []byte("tier: reviewed\n- r1: FIX done\n## a: Do\n"), "engineer")
	q, _ := Parse("p.md", []byte("tier: reviewed\nShared\n- r1: FIX done\n## a: Do\n"), "engineer")
	if p.Tier != q.Tier || !slices.Equal(p.Responses, q.Responses) || p.Tasks[0].Description != q.Tasks[0].Description || q.Context != "Shared" {
		t.Fatalf("%+v %+v", p, q)
	}
}

func TestYAMLContext(t *testing.T) {
	p, err := Parse("p.yaml", []byte("context: shared rules\ntasks:\n  - {id: a, description: x}\n"), "engineer")
	if err != nil || p.Context != "shared rules" {
		t.Fatal(p, err)
	}
}
