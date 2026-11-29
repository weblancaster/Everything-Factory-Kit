package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

// packlessFolderFactory onboards a Folder factory the way the desktop's New factory does, with no
// pack anywhere: interview (every question `next` returns answered, the two git-repo questions
// skipped), one workflow, done, discover, then `init --mode folder`, in a fresh folder with no git
// above it. Git is refused for the whole test. It leaves the working directory in that folder.
func packlessFolderFactory(t *testing.T) {
	t.Helper()
	repo, _ := discSetup(t, &cliSrc{fail: true})
	t.Setenv("GIT_CEILING_DIRECTORIES", filepath.Dir(repo))
	clearHarnessEnv(t)
	Register("kit", Kit(effect.NewRegistry()))
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("init", Init(reg))
	git := refuseGit(t)

	c, out, e := run(t, nil, "interview", "start")
	if c != 0 {
		t.Fatal(e)
	}
	// answerAll fails on a question it has no answer for, so a pack question would stop it here.
	answerAll(t, out, map[string]string{"goals": "keep my notes tidy", "constraints": "none", "never": "delete anything",
		"metrics": "notes filed per week", "cadence": "weekly", "harness": "", "sdlc.repo": "", "sdlc.merge": ""})
	wf := "id: tidy\nname: Tidy my notes\ntrigger: every Friday\ndone_when: the inbox is empty\nsteps:\n  - do: file each note under a topic folder\n    human_decides: false\n"
	if err := os.WriteFile("wf.yaml", []byte(wf), 0o644); err != nil {
		t.Fatal(err)
	}
	if c, _, e := run(t, nil, "interview", "workflow", "wf.yaml"); c != 0 {
		t.Fatal(e)
	}
	finishWorkflows(t, "tidy")
	if c, out, e := run(t, nil, "interview", "done"); c != 0 || strings.Contains(out, `"packs"`) {
		t.Fatalf("done: exit %d: %s %s", c, out, e)
	}
	// A plain folder with no toolchain: nothing to recommend, so nothing for the human to decide.
	if d := discJSON(t); len(d.Recommendations) != 0 || len(d.Undecided) != 0 {
		t.Fatalf("discover recommended for a plain folder: %+v", d)
	}
	bin := t.TempDir()
	for _, h := range []string{"codex", "claude"} {
		if err := os.WriteFile(filepath.Join(bin, h), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	if c, out, e := run(t, nil, "init", "--mode", "folder"); c != 0 {
		t.Fatalf("init --mode folder: exit %d: %s %s", c, out, e)
	}
	if n := git.n(); n != 0 {
		t.Fatalf("%d git calls: %v", n, git.list())
	}
}

// AC-14: `efk kit suggest` in a folder factory made from a packless interview prints [], not the
// whole catalogue: the factory's config has no packs, so it has no domain to suggest for.
func TestKitSuggestFolderFactoryWithoutPacks(t *testing.T) {
	packlessFolderFactory(t)
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("pending", Pending(reg))
	Register("apply", Apply(reg))
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	c, out, e := run(t, nil, "kit", "suggest")
	if c != 0 || strings.TrimSpace(out) != "[]" {
		t.Fatalf("exit %d: %s %s", c, out, e)
	}
}
