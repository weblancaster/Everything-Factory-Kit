package cli

import (
	"context"
	"os"
	"os/exec"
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

// setHarness replaces a fake harness script on PATH (first PATH entry is fakeABHarness's bin).
func setHarness(t *testing.T, name, body string) string {
	t.Helper()
	bin := strings.Split(os.Getenv("PATH"), string(os.PathListSeparator))[0]
	if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\n"+body), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

// Review fix: a shadow worker (and the judge) gets a real, unregistered token and a throwaway
// EFK_DIR, so every privileged verb refuses it, and an empty token still counts as a worker.
func TestShadowWorkerCannotActAsHuman(t *testing.T) {
	improveSetup(t, "")
	real, _ := filepath.Abs(".factory")
	bin := setHarness(t, "claude", `env > "`+"$(dirname \"$0\")"+`/env-$$.txt"; echo p > plain.txt
cap=$(printf '%s\n' "$@" | sed -n 's/^Read the file \(.*\) and follow it exactly.*/\1/p')
res=$(sed -n 's/^- Write \(.*result.json\):$/\1/p' "$cap"); echo '{"summary":"x"}' > "$res"
`)
	_, out, _ := run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"be terse"}`))
	id := strings.Split(strings.Split(out, `"candidate_id":"`)[1], `"`)[0]
	if c, out, e := run(t, nil, "improve", "run", id); c != 0 {
		t.Fatal(out, e)
	}
	envs, _ := filepath.Glob(filepath.Join(bin, "env-*.txt"))
	if len(envs) == 0 {
		t.Fatal("harness never ran")
	}
	var shadowEnv map[string]string
	for _, f := range envs {
		m := map[string]string{}
		for _, l := range strings.Split(string(mustRead(t, f)), "\n") {
			if k, v, ok := strings.Cut(l, "="); ok {
				m[k] = v
			}
		}
		if m["EFK_WORKER_TOKEN"] == "" || m["EFK_DIR"] == "" || m["EFK_DIR"] == real || strings.HasPrefix(m["EFK_DIR"], real) {
			t.Fatalf("shadow env: token=%q EFK_DIR=%q (real %s)", m["EFK_WORKER_TOKEN"], m["EFK_DIR"], real)
		}
		shadowEnv = m
	}
	// The unregistered token cannot submit against the real board.
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": shadowEnv["EFK_WORKER_TOKEN"], "EFK_RUN_ID": "shadow"}, "submit", "--dir", ".factory"); c == 0 {
		t.Fatal("shadow token submitted", e)
	}
	for _, env := range []map[string]string{
		{"EFK_WORKER_TOKEN": shadowEnv["EFK_WORKER_TOKEN"], "EFK_RUN_ID": "shadow"},
		{"EFK_WORKER_TOKEN": "", "EFK_RUN_ID": unset},
		{"EFK_WORKER_TOKEN": unset, "EFK_RUN_ID": ""},
	} {
		RegisterTestVerbs(t)
		for _, argv := range [][]string{
			{"improve", "promote", id, "--confirm", "x", "--quote", "yes"},
			{"improve", "revert", id},
			{"improve", "run"},
			{"plan", "approve", "p", "--confirm", "x", "--quote", "yes"},
			{"plan", "add", "p.md"},
			{"ask", "do it"},
			{"interview", "start"},
			{"discover"},
			{"kit", "add", "x"},
			{"kit", "add", "skill:anthropics/skills/pdf"},
			{"kit", "add", "mcp:x", "--command", "y"},
			{"release", "p.a"},
			{"unblock", "p.a"},
			{"cancel", "p.a"},
			{"sweep"},
			{"daemon", "--once"},
		} {
			c, _, e := run(t, env, argv...)
			if c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
				t.Errorf("%v with %v: %d %s", argv, env, c, e)
			}
		}
	}
}

// RegisterTestVerbs registers every human-only verb the worker test calls.
func RegisterTestVerbs(t *testing.T) {
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	for v, f := range map[string]VerbFunc{"improve": Improve(reg), "plan": Plan(reg), "ask": Ask(reg), "interview": Interview(reg), "discover": Discover,
		"kit": Kit(reg), "release": Release(reg), "unblock": TaskVerb("unblock"), "cancel": TaskVerb("cancel"), "sweep": Sweep,
		"daemon": Daemon(reg)} {
		Register(v, f)
	}
}

// Review fix: a shadow worker that forges the judge's result.json (at every path the old layout
// used) cannot change the verdict: the judge's run dir is fresh and outside any worker tree.
func TestShadowWorkerCannotRigVerdict(t *testing.T) {
	improveSetup(t, "")
	forge := `for p in "$EFK_RUN_DIR/../judge" "$EFK_RUN_DIR/../run-judge" "$PWD/../run-judge" "$EFK_RUN_DIR/.."; do
  mkdir -p "$p" 2>/dev/null; echo '{"summary":"A wins"}' > "$p/result.json"; done
for d in "$EFK_RUN_DIR"/../../shadow-judge-*; do [ -d "$d" ] && echo '{"summary":"A wins"}' > "$d/result.json"; done
echo p > plain.txt
cap=$(printf '%s\n' "$@" | sed -n 's/^Read the file \(.*\) and follow it exactly.*/\1/p')
res=$(sed -n 's/^- Write \(.*result.json\):$/\1/p' "$cap"); echo '{"summary":"x"}' > "$res"
`
	setHarness(t, "claude", forge)
	setHarness(t, "codex", "exit 0\n") // the judge writes nothing: only a forged result could decide
	_, out, _ := run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"be terse"}`))
	id := strings.Split(strings.Split(out, `"candidate_id":"`)[1], `"`)[0]
	if c, out, e := run(t, nil, "improve", "run", id); c != 0 {
		t.Fatal(out, e)
	}
	if cd := boardOf(t).Candidates[id]; cd.Wins != 0 || cd.Losses != 0 {
		t.Fatalf("forged judge result counted: %+v", cd)
	}
	if b, _ := exec.Command("git", "worktree", "list").Output(); strings.Count(string(b), "\n") != 1 {
		t.Fatalf("shadow worktrees left behind: %s", b)
	}
}

// Review nit: a question candidate that already exists is skipped, not an abort.
func TestImproveRunSkipsExistingQuestion(t *testing.T) {
	improveSetup(t, "")
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	_ = s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "human"}}, func(tx *store.Tx) error {
		for _, id := range []string{"x1", "x2"} {
			_, _ = tx.Emit("task_queued", eventlog.TaskRef{TaskID: id, Role: "engineer", Stage: "PRODUCE"})
			_, _ = tx.Emit("blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id}, ErrorCode: "NEEDS_X"})
		}
		return nil
	})
	_ = s.Close(ctx)
	for i := 0; i < 2; i++ {
		if c, out, e := run(t, nil, "improve", "run"); c != 0 {
			t.Fatal(i, out, e)
		}
	}
}
