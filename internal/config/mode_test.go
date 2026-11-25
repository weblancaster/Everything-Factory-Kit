package config

import (
	"strings"
	"testing"
)

// AC-1: a factory without `mode:` loads as code; the effective config names code.
func TestModeAbsentIsCode(t *testing.T) {
	c, err := Parse("efk.yaml", []byte(good), Options{})
	if err != nil {
		t.Fatal(err)
	}
	if c.Mode != "" || c.Folder() {
		t.Fatalf("mode %q folder %v", c.Mode, c.Folder())
	}
	eff, src, err := Effective(c, c, nil)
	if err != nil || eff.Mode != ModeCode || src["mode"] != SrcDefault || eff.Folder() {
		t.Fatalf("effective mode %q (%s) %v", eff.Mode, src["mode"], err)
	}
	var nilCfg *Config
	if nilCfg.Folder() {
		t.Fatal("nil config is a folder factory")
	}
}

func TestModeValues(t *testing.T) {
	for _, m := range []string{ModeCode, ModeFolder} {
		c, err := Parse("efk.yaml", []byte("mode: "+m+"\n"), Options{})
		if err != nil || c.Mode != m || c.Folder() != (m == ModeFolder) {
			t.Fatalf("%s: %+v %v", m, c, err)
		}
	}
	_, err := Parse("efk.yaml", []byte("name: x\nmode: git\n"), Options{})
	if c, msg := code(t, err); c != "CONFIG_INVALID" || !strings.Contains(msg, "efk.yaml:2 mode") {
		t.Fatalf("%s %s", c, msg)
	}
}

// AC-5: a folder factory takes no sdlc block (even an empty one) and no git.*/gh.* effect.
func TestModeFolderRefusesGitKeys(t *testing.T) {
	kinds := Options{Kinds: map[string][]string{"git.merge_pr": nil, "gh.pr_create": nil}}
	for name, src := range map[string]string{
		"sdlc block":   "mode: folder\nsdlc:\n  repos: [o/r]\n",
		"empty sdlc":   "mode: folder\nsdlc: {}\n",
		"base only":    "mode: folder\nsdlc:\n  base_branches: [main]\n",
		"merge effect": "mode: folder\neffects:\n  git.merge_pr: {enabled: true}\n",
		"pr disabled":  "mode: folder\neffects:\n  gh.pr_create: {enabled: false}\n",
	} {
		_, err := Parse("efk.yaml", []byte(src), kinds)
		c, msg := code(t, err)
		if c != "CONFIG_INVALID" || !strings.Contains(msg, "folder factory") || !strings.Contains(msg, "efk.yaml:") {
			t.Errorf("%s: %s %s", name, c, msg)
		}
	}
	_, err := Parse("efk.yaml", []byte("mode: folder\nsdlc:\n  repos: [o/r]\neffects:\n  gh.pr_create: {enabled: true}\n  git.merge_pr: {enabled: true}\n"), kinds)
	_, msg := code(t, err)
	for _, want := range []string{"efk.yaml:2 sdlc:", "efk.yaml:5 effects.gh.pr_create:", "efk.yaml:6 effects.git.merge_pr:"} {
		if !strings.Contains(msg, want) {
			t.Errorf("missing %q in %s", want, msg)
		}
	}
	// The same keys are fine in a code factory, explicit or by default.
	for _, src := range []string{"mode: code\nsdlc:\n  repos: [o/r]\neffects:\n  git.merge_pr: {enabled: true}\n", "sdlc: {}\n"} {
		if _, err := Parse("efk.yaml", []byte(src), kinds); err != nil {
			t.Fatalf("%q: %v", src, err)
		}
	}
	// A folder factory may still name other effect kinds and roles.
	if _, err := Parse("efk.yaml", []byte("mode: folder\npacks: [sdlc]\nroles:\n  engineer: {stage: PRODUCE, command: \"true\"}\ngates:\n  commands:\n    test: \"true\"\n"), kinds); err != nil {
		t.Fatal(err)
	}
}

// Mode is a safety key: it changes only through `efk apply` (the config approval item).
func TestModeIsSafety(t *testing.T) {
	if Class("mode", nil) != Safety {
		t.Fatal("mode is not a safety key")
	}
	file, _ := Parse("efk.yaml", []byte("mode: folder\n"), Options{})
	ch := Diff(file, &Config{})
	if len(ch) != 1 || ch[0].Path != "mode" || ch[0].To != ModeFolder {
		t.Fatalf("%+v", ch)
	}
	// The file's mode never reaches the effective config before it is applied.
	if eff, _, err := Effective(file, &Config{}, nil); err != nil || eff.Mode != ModeCode {
		t.Fatalf("%q %v", eff.Mode, err)
	}
	if _, _, err := Effective(file, &Config{}, []Override{{Path: "mode", Value: ModeFolder, Source: SrcFlag}}); err == nil {
		t.Fatal("mode overridden")
	}
	if !strings.Contains(Docs(), "| `mode` | string (code\\|folder) | safety | code |") {
		t.Fatal("docs row for mode")
	}
}
