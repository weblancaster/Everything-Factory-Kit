package cli

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// fakeABHarness puts fake `claude` (engineer) and `codex` (reviewer) on PATH. The engineer writes
// good.txt when its capsule carries the candidate prompt, else plain.txt; the reviewer picks the
// side whose diff shows good.txt. Neither is a real harness; no tokens.
func fakeABHarness(t *testing.T) {
	t.Helper()
	bin := t.TempDir()
	common := `cap=$(printf '%s\n' "$@" | sed -n 's/^Read the file \(.*\) and follow it exactly.*/\1/p')
res=$(sed -n 's/^- Write \(.*result.json\):$/\1/p' "$cap")
`
	eng := "#!/bin/sh\n" + common + `if grep -q PROMPT-GOOD "$cap"; then echo g > good.txt; else echo p > plain.txt; fi
echo '{"summary":"done"}' > "$res"
`
	rev := "#!/bin/sh\n" + common + `pick=$(awk '/^### /{s=$2} /good.txt/{print s; exit}' "$cap")
echo "{\"summary\":\"${pick:-tie} looks better\"}" > "$res"
`
	_ = os.WriteFile(filepath.Join(bin, "claude"), []byte(eng), 0o755)
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte(rev), 0o755)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func improveSetup(t *testing.T, extra string) {
	t.Helper()
	t.Chdir(t.TempDir())
	gitT(t, "init", "-q", "-b", "main")
	_ = os.WriteFile(".gitignore", []byte(".factory/\n"), 0o644)
	commitAll(t)
	fakeABHarness(t)
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	for v, f := range map[string]VerbFunc{"pending": Pending(reg), "apply": Apply(reg), "plan": Plan(reg), "improve": Improve(reg)} {
		Register(v, f)
	}
	_ = os.MkdirAll(".factory", 0o755)
	cfg := "roles:\n  engineer: {stage: PRODUCE, harness: claude-code, model: claude-sonnet-4-5, env_allow: [PATH, HOME]}\n" +
		"  reviewer: {stage: VERIFY, checks: engineer, harness: codex, model: gpt-5, env_allow: [PATH, HOME]}\n" +
		"gates:\n  commands:\n    test: \"true\"\n" + extra
	_ = os.WriteFile(".factory/efk.yaml", []byte(cfg), 0o644)
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	_ = os.WriteFile("p.md", []byte("## a: one\n## b: two\n## c: three\n"), 0o644)
	if c, _, e := run(t, nil, "plan", "add", "p.md"); c != 0 {
		t.Fatal(e)
	}
	// Record three finished engineer tasks to replay.
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "human"}}, func(tx *store.Tx) error {
		for _, id := range []string{"p.a", "p.b", "p.c"} {
			ref := eventlog.TaskRef{TaskID: id, RunID: "r-" + id, Role: "engineer"}
			for _, typ := range []string{"claimed", "submitted", "verified_pass"} {
				if _, err := tx.Emit(typ, eventlog.RunData{TaskRef: ref}); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func writeSpec(t *testing.T, body string) string {
	_ = os.WriteFile("spec.json", []byte(body), 0o644)
	return "spec.json"
}

func appliedCfg(t *testing.T) string {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	_, sha, err := config.Applied(ctx, s, eventlog.Blobs{Dir: ".factory/blobs/sha256"})
	if err != nil {
		t.Fatal(err)
	}
	return sha
}

func TestImproveAutoPromotesAndReverts(t *testing.T) {
	improveSetup(t, "")
	before := appliedCfg(t)
	cfgBefore, _ := os.ReadFile(".factory/efk.yaml")
	c, out, e := run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"PROMPT-GOOD: add tests first."}`))
	if c != 0 {
		t.Fatal(e)
	}
	id := strings.Split(strings.Split(out, `"candidate_id":"`)[1], `"`)[0]
	if c, out, e := run(t, nil, "improve", "run"); c != 0 || !strings.Contains(out, `"promoted":true`) {
		t.Fatal(out, e)
	}
	b := boardOf(t)
	if cd := b.Candidates[id]; cd.Status != "promoted" || cd.Wins != 3 || cd.Losses != 0 {
		t.Fatalf("%+v", cd)
	}
	// Promotion never touches safety keys, effects, gates or approvals: the applied baseline and
	// the config file are byte-identical, and the only change is the role prompt in the capsule.
	if appliedCfg(t) != before {
		t.Fatal("promotion changed the applied config")
	}
	if cfgAfter, _ := os.ReadFile(".factory/efk.yaml"); string(cfgAfter) != string(cfgBefore) {
		t.Fatal("promotion edited efk.yaml")
	}
	if got := liveRoleBody(b, eventlog.Blobs{Dir: ".factory/blobs/sha256"}, "engineer"); !strings.Contains(got, "PROMPT-GOOD") {
		t.Fatal(got)
	}
	// Events: proposed, 6 evals, promoted.
	ev, _ := os.ReadFile(".factory/events.jsonl")
	if strings.Count(string(ev), `"candidate_promoted"`) != 1 || strings.Count(string(ev), `"eval_recorded"`) != 6 {
		t.Fatal(string(ev))
	}
	if c, _, e := run(t, nil, "improve", "revert", id); c != 0 {
		t.Fatal(e)
	}
	b = boardOf(t)
	if b.Candidates[id].Status != "reverted" || liveRoleBody(b, eventlog.Blobs{Dir: ".factory/blobs/sha256"}, "engineer") != "" {
		t.Fatalf("%+v", b.Candidates[id])
	}
	if !strings.Contains(string(mustRead(t, ".factory/events.jsonl")), `"candidate_reverted"`) {
		t.Fatal("no revert event")
	}
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "x"}, "improve", "revert", id); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatal(e)
	}
}

func TestImproveLoserNotPromoted(t *testing.T) {
	improveSetup(t, "")
	_, out, _ := run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"be terse"}`))
	id := strings.Split(strings.Split(out, `"candidate_id":"`)[1], `"`)[0]
	if c, out, e := run(t, nil, "improve", "run"); c != 0 || strings.Contains(out, "promoted") {
		t.Fatal(out, e)
	}
	if b := boardOf(t); b.Candidates[id].Status != "proposed" || b.Candidates[id].Wins != 0 {
		t.Fatalf("%+v", b.Candidates[id])
	}
}

func TestImproveAutoPromoteOffNeedsHuman(t *testing.T) {
	improveSetup(t, "improve:\n  auto_promote: false\n  min_wins: 2\n")
	_, out, _ := run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"PROMPT-GOOD"}`))
	id := strings.Split(strings.Split(out, `"candidate_id":"`)[1], `"`)[0]
	if c, out, e := run(t, nil, "improve", "run"); c != 0 || strings.Contains(out, `"promoted":true`) {
		t.Fatal(out, e)
	}
	if boardOf(t).Candidates[id].Status != "proposed" {
		t.Fatal("auto-promoted with auto_promote: false")
	}
	if c, _, _ := run(t, nil, "improve", "promote", id, "--confirm", "nope"); c == 0 {
		t.Fatal("wrong token")
	}
	if c, _, e := run(t, nil, "improve", "promote", id, "--confirm", token(t, "improve:"+id)); c != 0 {
		t.Fatal(e)
	}
	if boardOf(t).Candidates[id].Status != "promoted" {
		t.Fatal("not promoted")
	}
}

func TestImproveSpecCannotTouchSafety(t *testing.T) {
	improveSetup(t, "")
	for _, k := range []string{`"model":"gpt-5"`, `"effects":{}`, `"gates":{}`, `"approvals":{}`, `"harness":"codex"`} {
		if c, _, e := run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"x",`+k+`}`)); c == 0 || !strings.Contains(e, "IMPROVE_SPEC_INVALID") {
			t.Fatal(k, e)
		}
	}
	// improve.* are safety keys: no --set / EFK_SET_ override.
	if _, err := config.ParseOverrides([]string{"improve.auto_promote=false"}, nil, nil); err == nil {
		t.Fatal("improve.auto_promote overridable")
	}
	if _, err := config.ParseOverrides([]string{"improve.min_wins=1"}, nil, nil); err == nil {
		t.Fatal("improve.min_wins overridable")
	}
}

func TestClarificationLoop(t *testing.T) {
	improveSetup(t, "")
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	_ = s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "human"}}, func(tx *store.Tx) error {
		for _, id := range []string{"x1", "x2"} {
			_, _ = tx.Emit("task_queued", eventlog.TaskRef{TaskID: id, Role: "engineer", Stage: "PRODUCE"})
			_, _ = tx.Emit("blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id}, ErrorCode: "NEEDS_DB_CREDS"})
		}
		return nil
	})
	_ = s.Close(ctx)
	if c, out, e := run(t, nil, "improve", "run"); c != 0 || !strings.Contains(out, "question:NEEDS_DB_CREDS") {
		t.Fatal(out, e)
	}
	b := boardOf(t)
	var qid string
	for id, c := range b.Candidates {
		if c.TargetKind == "question" {
			qid = id
		}
	}
	if b.Candidates[qid].Status != "proposed" {
		t.Fatal("question auto-promoted")
	}
	_, out, _ := run(t, nil, "pending")
	if !strings.Contains(out, "improve:"+qid) {
		t.Fatal(out)
	}
	if c, out, e := run(t, nil, "improve", "promote", qid, "--confirm", token(t, "improve:"+qid)); c != 0 || !strings.Contains(out, "interview") {
		t.Fatal(out, e)
	}
	st := mustRead(t, ".factory/interview/state.json")
	if !strings.Contains(string(st), "NEEDS_DB_CREDS") {
		t.Fatal(string(st))
	}
	// A second run does not re-propose the same reason.
	_, out, _ = run(t, nil, "improve", "run")
	if strings.Contains(out, "question:") {
		t.Fatal(out)
	}
	_ = board.StatusBlockedHuman
}

func mustRead(t *testing.T, p string) []byte {
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
