package compile

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
)

// A folder factory compiles without git: mode: folder, no effects, no sdlc block, a placeholder
// test gate to replace with a check on the output, and the workflow roles and checker of a code
// factory. Repo build files and the origin are ignored.
func TestCompileFolder(t *testing.T) {
	env := Env{Installed: []string{"sdlc"}, LookPath: fakePath("claude", "codex"), Root: "testdata/repo", Name: "desk",
		Origin: "git@github.com:acme/widget.git", Base: "trunk", Mode: config.ModeFolder}
	got, err := Compile(intent(t, "workflow"), env)
	if err != nil {
		t.Fatal(err)
	}
	gp := filepath.Join("testdata", "folder.efk.yaml.golden")
	if *update {
		_ = os.WriteFile(gp, got, 0o644)
	}
	want, _ := os.ReadFile(gp)
	if string(got) != string(want) {
		t.Fatalf("golden mismatch (go test -update):\n%s", got)
	}
	s := string(got)
	for _, bad := range []string{"sdlc:", "git.", "gh.", "effects:", "acme/widget", "trunk", "make test"} {
		if strings.Contains(s, bad) {
			t.Errorf("folder config has %q", bad)
		}
	}
	for _, w := range []string{"\nmode: folder\n", "    test: \"true\"  # replace with a check on your output, e.g. test -s shortlist.csv\n",
		"  wf-scan-s1:", "  wf-scan-check:", "    checks: wf-scan-s3"} {
		if !strings.Contains(s, w) {
			t.Errorf("folder config lacks %q", w)
		}
	}
	c := validate(t, got)
	if !c.Folder() || len(c.Effects) != 0 || c.Gates.Commands["test"] != "true" {
		t.Fatalf("%+v", c)
	}
	// --test replaces the placeholder gate.
	env.Test = "test -s shortlist.csv"
	got, err = Compile(intent(t, "workflow"), env)
	if err != nil {
		t.Fatal(err)
	}
	if c := validate(t, got); c.Gates.Commands["test"] != "test -s shortlist.csv" || strings.Contains(string(got), "# replace with") {
		t.Fatalf("%s", got)
	}
}

// AC-1: Env without a mode and Env{Mode: code} render the same code factory.
func TestCompileCodeModeUnchanged(t *testing.T) {
	env := Env{Installed: []string{"sdlc"}, LookPath: fakePath("claude", "codex"), Root: "testdata/repo", Name: "widget",
		Origin: "git@github.com:other/ignored.git", Base: "main"}
	a, err := Compile(intent(t, "workflow"), env)
	if err != nil {
		t.Fatal(err)
	}
	env.Mode = config.ModeCode
	b, err := Compile(intent(t, "workflow"), env)
	if err != nil || string(a) != string(b) || strings.Contains(string(a), "mode:") {
		t.Fatalf("%v\n%s", err, b)
	}
}
