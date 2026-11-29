package cli

import (
	"bytes"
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

// AC-16: a Folder factory end to end, through the verbs, with no pack anywhere. The interview never
// asks for one (packlessFolderFactory fails on a question it has no answer for), the intent and the
// stored state name none, and init --mode folder writes a config with no packs, effects or sdlc.
func TestInterviewToFolderFactoryWithoutPacks(t *testing.T) {
	packlessFolderFactory(t)
	cfg := string(must(os.ReadFile(".factory/efk.yaml")))
	if !strings.Contains(cfg, "\nmode: folder\n") {
		t.Fatalf("no mode: folder:\n%s", cfg)
	}
	for _, l := range strings.Split(cfg, "\n") {
		if strings.HasPrefix(l, "packs:") || strings.HasPrefix(l, "effects:") || strings.HasPrefix(l, "sdlc:") {
			t.Errorf("folder config line %q", l)
		}
	}
	for _, f := range []string{".factory/intent.yaml", ".factory/interview/state.json"} {
		if b := string(must(os.ReadFile(f))); strings.Contains(b, "packs") {
			t.Errorf("%s names packs:\n%s", f, b)
		}
	}
}

// AC-15 through the verbs: an interview an older efk started (its state.json holds the packs answer and
// the answers to that pack's own questions, never the two code-factory ones) resumes at sdlc.repo and
// finishes, and the `done` it ends with names no pack: not in its JSON, not in intent.yaml and not in
// the intent_recorded event.
func TestOlderInterviewFinishesWithoutPacks(t *testing.T) {
	t.Chdir(t.TempDir())
	clearHarnessEnv(t)
	Register("interview", sdlcInterview())
	older := `{"answers": {"packs": "marketing", "marketing.clients": "clients/acme", "marketing.networks": "linkedin", "marketing.cadence": "", "marketing.voice": "",
  "goals": "grow the brand", "constraints": "none", "never": "post unreviewed", "metrics": "followers gained per week", "cadence": "weekly", "harness": ""}}` + "\n"
	if err := os.MkdirAll(".factory/interview", 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(".factory/interview/state.json", []byte(older), 0o644); err != nil {
		t.Fatal(err)
	}
	c, out, e := run(t, nil, "interview", "next")
	if o := ivNext(t, out); c != 0 || o.Done || o.Question.ID != "sdlc.repo" {
		t.Fatalf("an older interview resumes at %q, want sdlc.repo: %s %s", o.Question.ID, out, e)
	}
	// answerAll fails on a question it has no answer for: a packs question, or any other, would stop it here.
	answerAll(t, out, map[string]string{"sdlc.repo": "", "sdlc.merge": ""})
	wf := "id: post\nname: Post to LinkedIn\ntrigger: every Monday\ndone_when: the post is scheduled\nsteps:\n  - do: draft and schedule the post\n    human_decides: false\n"
	if err := os.WriteFile("wf.yaml", []byte(wf), 0o644); err != nil {
		t.Fatal(err)
	}
	if c, _, e := run(t, nil, "interview", "workflow", "wf.yaml"); c != 0 {
		t.Fatal(e)
	}
	finishWorkflows(t, "post")
	c, out, e = run(t, nil, "interview", "done")
	if c != 0 || strings.Contains(out, `"packs"`) {
		t.Fatalf("done: exit %d: %s %s", c, out, e)
	}
	for _, f := range []string{".factory/intent.yaml", ".factory/events.jsonl"} {
		if b := must(os.ReadFile(f)); bytes.Contains(b, []byte("packs")) || bytes.Contains(b, []byte("marketing")) {
			t.Errorf("%s names a pack:\n%s", f, b)
		}
	}
	// What the old interview kept stays where it was put: nothing reads it, and nothing deleted it.
	if got := ivAnswers(t)["packs"]; got != "marketing" {
		t.Errorf("state.json lost the stored packs answer: %q", got)
	}
}

// AC-14: `efk kit suggest` follows the applied config's packs. A config with none (no key, or an empty
// list) gets none, not the catalogue; a code factory's sdlc gets the sdlc entries for its stages.
func TestKitSuggestFollowsTheConfigsPacks(t *testing.T) {
	for _, c := range []struct{ name, packs, want string }{
		{"no packs key", "", "[]"},
		{"empty packs", "packs: []\n", "[]"},
		{"sdlc", "packs: [sdlc]\n", `[{"id":"git-cli","stage":"PRODUCE"`},
	} {
		t.Run(c.name, func(t *testing.T) {
			kitSetupPacks(t, c.packs)
			code, out, e := run(t, nil, "kit", "suggest")
			if out = strings.TrimSpace(out); code != 0 || !(out == c.want || (c.want != "[]" && strings.HasPrefix(out, c.want))) {
				t.Fatalf("exit %d: %s %s", code, out, e)
			}
		})
	}
}
