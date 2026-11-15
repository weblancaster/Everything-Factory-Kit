package worker

import (
	"flag"
	"os"
	"path/filepath"
	"testing"
)

var update = flag.Bool("update", false, "rewrite golden files")

func golden(t *testing.T, name string, got []byte) {
	t.Helper()
	p := filepath.Join("testdata", name)
	if *update {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != string(got) {
		t.Fatalf("%s mismatch (go test -update):\n%s", name, got)
	}
}

func TestCapsuleMinimal(t *testing.T) {
	b, err := Capsule{TaskID: "t1", Attempt: 1, Description: "Add a health endpoint.", Role: "engineer",
		Workspace: "/repo", ArtifactsDir: "/repo/.factory/artifacts/r1", ResultPath: "/repo/.factory/runs/r1/result.json"}.Render()
	if err != nil {
		t.Fatal(err)
	}
	golden(t, "capsule/minimal.golden", b)
}

func TestCapsuleFull(t *testing.T) {
	b, err := Capsule{TaskID: "t2", Attempt: 2, Description: "Post the launch note.", Intent: "Grow signups; never mislead.",
		Rubric: []string{"Under 280 chars", "Links the changelog"}, Lessons: []string{"Avoid hashtags."},
		Role: "writer", RoleBody: "You write short, concrete posts.", Workspace: "/clients/acme",
		ArtifactsDir: "/f/artifacts/r2", ResultPath: "/f/runs/r2/result.json", Checks: []string{"length", "links"}}.Render()
	if err != nil {
		t.Fatal(err)
	}
	golden(t, "capsule/full.golden", b)
}
