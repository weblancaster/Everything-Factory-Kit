package cli

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// greenView answers `gh pr view` like GitHub for a PR on main with green CI; other calls fall through.
const greenView = `if [ "$2" = view ]; then echo '{"baseRefName":"main","statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}]}'; exit 0; fi`

func fakeGHBin(t *testing.T, script string) string {
	t.Helper()
	if !strings.Contains(script, "view") {
		script = greenView + "\n" + script
	}
	bin := t.TempDir()
	rec := filepath.Join(bin, "rec")
	sh := "#!/bin/sh\nif [ \"$1\" = auth ]; then exit 0; fi\nprintf '%s\\n' \"$@\" >> " + rec + "\nenv | grep -E '^GH_(TOKEN|CONFIG_DIR)=' >> " + rec + "\n" + script + "\n"
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte(sh), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return rec
}

const sdlcCfg = "sdlc:\n  repos: [o/r]\n"

func releaseSetup(t *testing.T, tier string) {
	t.Helper()
	releaseSetupCfg(t, tier, sdlcCfg)
}

func releaseSetupCfg(t *testing.T, tier, extra string) {
	t.Helper()
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n"+extra)
	reg := effect.NewRegistry()
	if err := sdlc.Register(reg, nil); err != nil {
		t.Fatal(err)
	}
	Register("release", Release(reg, sdlc.PRGates{}))
	Register("pending", Pending(reg))
	seedClaimTier(t, "tok-1", tier)
	writeResult(t, "r1", `{"summary":"s","pr":{"repo":"o/r","number":7,"head_sha":"`+gitT(t, "rev-parse", "HEAD")+`"}}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
}

func TestReleaseMergesVerifiedTask(t *testing.T) {
	releaseSetup(t, "AUTO")
	rec := fakeGHBin(t, "exit 0")
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "release", "t1"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("%d %s", c, e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	c, out, e := run(t, nil, "release", "t1")
	if c != 0 || !strings.Contains(out, `"status":"executed"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusReleased {
		t.Fatalf("%+v", tk)
	}
	r, _ := os.ReadFile(rec)
	if !strings.Contains(string(r), "--match-head-commit\n"+gitT(t, "rev-parse", "HEAD")) || strings.Contains(string(r), "GH_TOKEN=") {
		t.Fatal(string(r))
	}
	if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "ILLEGAL_TRANSITION") {
		t.Fatalf("again: %d %s", c, e)
	}
}

func TestReleaseRefusesUnverifiedAndNoPR(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n")
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("release", Release(reg, sdlc.PRGates{}))
	seedClaim(t, "tok-1")
	if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "ILLEGAL_TRANSITION") {
		t.Fatalf("%d %s", c, e)
	}
	writeResult(t, "r1", `{"summary":"s"}`)
	_, _, _ = run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit")
	unsetEnv(t, "EFK_WORKER_TOKEN")
	_, _, _ = run(t, nil, "verify", "t1")
	if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "RESULT_NO_PR") {
		t.Fatalf("%d %s", c, e)
	}
}

func TestReleaseHumanTierNeedsYes(t *testing.T) {
	releaseSetup(t, "HUMAN")
	fakeGHBin(t, "exit 0")
	c, out, e := run(t, nil, "release", "t1")
	if c == 0 || !strings.Contains(e, "APPROVAL_REQUIRED") {
		t.Fatalf("%d %s %s", c, out, e)
	}
	withTTY(t, true)
	tok := token(t, "effect:merge-t1-a1")
	if c, out, e := run(t, nil, "release", "t1", "--confirm", tok); c != 0 || task(t, "t1").Status != board.StatusReleased {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

func seedClaimTier(t *testing.T, tok, tier string) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "test"}}, func(tx *store.Tx) error {
		if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t1", Role: "engineer", Tier: tier}); err != nil {
			return err
		}
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r1"}, WorkerTokenSHA256: worker.TokenSHA(tok)})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

// Release binds the result recorded at submit (blob by artifacts_sha256), never today's file.
func TestReleaseIgnoresResultRewrittenAfterVerify(t *testing.T) {
	releaseSetup(t, "AUTO")
	rec := fakeGHBin(t, "exit 0")
	writeResult(t, "r1", `{"summary":"s","pr":{"repo":"evil/other","number":99,"head_sha":"deadbeef"}}`)
	if c, out, e := run(t, nil, "release", "t1"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	r, _ := os.ReadFile(rec)
	if strings.Contains(string(r), "evil/other") || strings.Contains(string(r), "\n99\n") || !strings.Contains(string(r), "o/r") {
		t.Fatal(string(r))
	}
}

func TestReleaseRefusesRepoNotAllowed(t *testing.T) {
	releaseSetupCfg(t, "AUTO", "")
	rec := fakeGHBin(t, "exit 0")
	if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "REPO_NOT_ALLOWED") {
		t.Fatalf("%d %s", c, e)
	}
	if _, err := os.Stat(rec); err == nil {
		t.Fatal("gh ran")
	}
}

// The merge is bound to the commit EFK verified, never the worker's claimed head.
func TestReleaseMergesVerifiedSHA(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n"+sdlcCfg)
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("release", Release(reg, sdlc.PRGates{}))
	seedClaimTier(t, "tok-1", "AUTO")
	writeResult(t, "r1", `{"summary":"s","pr":{"repo":"o/r","number":7}}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	rec := fakeGHBin(t, "exit 0")
	if c, out, e := run(t, nil, "release", "t1"); c != 0 {
		t.Fatalf("%s %s", out, e)
	}
	r, _ := os.ReadFile(rec)
	if !strings.Contains(string(r), "--match-head-commit\n"+gitT(t, "rev-parse", "HEAD")+"\n") {
		t.Fatal(string(r))
	}
}

// crashMidMerge records the in-flight marker of the merge and stops, as a SIGKILLed release would.
func crashMidMerge(t *testing.T) {
	t.Helper()
	fakeGHBin(t, "exit 1") // propose path only; never reached for execution here
	ctx := context.Background()
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	reg.Blobs = eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}
	b, _ := store.Open(".factory", store.Options{}).Board(ctx)
	tk := b.Tasks["t1"]
	params := `{"repo":"o/r","pr":7,"head_sha":"` + tk.VerifiedSHA + `","artifacts_sha256":"` + tk.ArtifactsSHA256 + `"}`
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	m := store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "test"}}
	if _, err := effect.Propose(ctx, s, reg, &policy.Engine{}, func(_ context.Context, nb board.Board) (policy.Facts, error) { return policy.Facts{Board: nb}, nil }, m,
		policy.Proposal{EffectID: "merge-t1-a1", Kind: sdlc.MergeKind, Params: []byte(params), Task: board.Task{TaskID: "t1"}}); err != nil {
		t.Fatal(err)
	}
	if err := s.Mutate(ctx, m, func(tx *store.Tx) error {
		_, err := tx.Emit("effect_approved", eventlog.EffectData{EffectID: "merge-t1-a1", Attempting: true})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestReleaseReconcilesCrashedMerge(t *testing.T) {
	t.Run("merged", func(t *testing.T) {
		releaseSetup(t, "AUTO")
		crashMidMerge(t)
		head := gitT(t, "rev-parse", "HEAD")
		rec := fakeGHBin(t, `case "$2" in view) echo '{"state":"MERGED","headRefOid":"`+head+`","mergeCommit":{"oid":"m"}}';; *) exit 3;; esac`)
		if c, out, e := run(t, nil, "release", "t1"); c != 0 || task(t, "t1").Status != board.StatusReleased {
			t.Fatalf("%d %s %s", c, out, e)
		}
		if r, _ := os.ReadFile(rec); strings.Contains(string(r), "merge\n") {
			t.Fatal("merged twice: " + string(r))
		}
	})
	t.Run("open", func(t *testing.T) {
		releaseSetup(t, "AUTO")
		crashMidMerge(t)
		fakeGHBin(t, `case "$2" in view) echo '{"state":"OPEN","headRefOid":"x","baseRefName":"main","statusCheckRollup":[]}';; *) exit 0;; esac`)
		c, out, e := run(t, nil, "release", "t1")
		if c != 0 || !strings.Contains(out, "merge-t1-a1-r2") || task(t, "t1").Status != board.StatusReleased {
			t.Fatalf("%d %s %s", c, out, e)
		}
	})
}

func TestReleaseRefusesBaseAndRedChecks(t *testing.T) {
	t.Run("base", func(t *testing.T) {
		releaseSetup(t, "AUTO")
		rec := fakeGHBin(t, `if [ "$2" = view ]; then echo '{"baseRefName":"prod","statusCheckRollup":[]}'; exit 0; fi`)
		if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "BASE_NOT_ALLOWED") {
			t.Fatalf("%d %s", c, e)
		}
		if r, _ := os.ReadFile(rec); strings.Contains(string(r), "merge\n") {
			t.Fatal(string(r))
		}
	})
	t.Run("checks", func(t *testing.T) {
		releaseSetup(t, "AUTO")
		rec := fakeGHBin(t, `if [ "$2" = view ]; then echo '{"baseRefName":"main","statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}]}'; exit 0; fi`)
		if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "CHECKS_NOT_GREEN") || task(t, "t1").Status == board.StatusReleased {
			t.Fatalf("%d %s", c, e)
		}
		if r, _ := os.ReadFile(rec); strings.Contains(string(r), "\nmerge\n") || strings.HasPrefix(string(r), "pr\nmerge") {
			t.Fatal(string(r))
		}
	})
}

// A worker that only names a branch: release pushes it (ambient git) and opens the PR via the
// gh.pr_create effect, then merges that PR. No GH token anywhere.
func TestReleaseOpensPRFromBranch(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n"+sdlcCfg+"  base_branches: [main]\n")
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("release", Release(reg, sdlc.PRGates{}))
	remote := t.TempDir()
	gitT(t, "init", "-q", "--bare", remote)
	gitT(t, "remote", "add", "origin", remote)
	gitT(t, "checkout", "-q", "-b", "efk/t1")
	head := commitAll(t)
	seedClaimTier(t, "tok-1", "AUTO")
	writeResult(t, "r1", `{"summary":"Add thing","branch":"efk/t1"}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	rec := fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/42; fi; exit 0`)
	c, out, e := run(t, nil, "release", "t1")
	if c != 0 || task(t, "t1").Status != board.StatusReleased {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if got := gitT(t, "--git-dir", remote, "rev-parse", "refs/heads/efk/t1"); got != head {
		t.Fatalf("pushed %s want %s", got, head)
	}
	r, _ := os.ReadFile(rec)
	if !strings.Contains(string(r), "create\n--repo\no/r\n--head\nefk/t1\n--base\nmain") || !strings.Contains(string(r), "merge\n42\n") || strings.Contains(string(r), "GH_TOKEN=") {
		t.Fatal(string(r))
	}
}

func TestReleaseWaitsOnPendingChecks(t *testing.T) {
	releaseSetup(t, "AUTO")
	view := func(rollup string) string {
		return `if [ "$2" = view ]; then echo '{"baseRefName":"main","statusCheckRollup":` + rollup + `}'; exit 0; fi`
	}
	pending := `[{"name":"ci","status":"IN_PROGRESS","conclusion":""}]`
	fakeGHBin(t, view(pending))
	for i := 0; i < 3; i++ {
		if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "CHECKS_PENDING") || task(t, "t1").Status != board.StatusVerifiedPass {
			t.Fatalf("%d %s", c, e)
		}
	}
	count := func() (n, failed int, status string) {
		s := (&cfgEnv{dir: ".factory"}).store()
		defer func() { _ = s.Close(context.Background()) }()
		b, _ := s.Board(context.Background())
		for _, ef := range b.Effects {
			if ef.Kind == MergeKind {
				n++
				if ef.Status == board.EffectFailed {
					failed++
				}
				status = ef.Status
			}
		}
		return
	}
	if n, f, _ := count(); n != 1 || f != 0 {
		t.Fatalf("effects=%d failed=%d", n, f)
	}
	rec := fakeGHBin(t, view(`[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}]`)+"\nexit 0")
	if c, out, e := run(t, nil, "release", "t1"); c != 0 || !strings.Contains(out, "merge-t1-a1") || task(t, "t1").Status != board.StatusReleased {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if n, f, st := count(); n != 1 || f != 0 || st != board.EffectExecuted {
		t.Fatalf("effects=%d failed=%d status=%s", n, f, st)
	}
	if r, _ := os.ReadFile(rec); !strings.Contains(string(r), "merge\n") {
		t.Fatal(string(r))
	}
}

func TestPRTitle(t *testing.T) {
	long := "feat: " + strings.Repeat("x", 80)
	for _, c := range []struct{ res, commit, want string }{
		{"fix(interview): keep commas", "feat(release): wait on CI", "fix(interview): keep commas"},
		{"", "feat(release): wait on CI", "feat(release): wait on CI"},
		{"Fixed many things.\nMore.", "wip stuff", "chore: t1"},
		{long, long, "chore: t1"},
	} {
		if got := prTitle(c.res, c.commit, "t1"); got != c.want || len(got) > 72 {
			t.Errorf("prTitle(%q,%q)=%q want %q", c.res, c.commit, got, c.want)
		}
	}
	if got := prTitle("", "", strings.Repeat("a", 100)); len(got) != 72 {
		t.Errorf("len %d", len(got))
	}
}

func TestPRBody(t *testing.T) {
	b := prBody("Did X because Y", firstParagraph("First para.\nstill.\n\nSecond."), "t1", "abc123")
	want := "## What\n\nDid X because Y\n\n## Why\n\nFirst para.\nstill.\n\n---\nOpened by EFK for task t1 (verified abc123)."
	if b != want {
		t.Fatalf("%q", b)
	}
}

// The first commit on the branch since base is the title when the result has none.
func TestFirstCommitSubject(t *testing.T) {
	workSetup(t, "")
	gitT(t, "branch", "-M", "main")
	gitT(t, "checkout", "-q", "-b", "efk/t1")
	if err := os.WriteFile("a.txt", []byte("a"), 0o600); err != nil {
		t.Fatal(err)
	}
	gitT(t, "add", "-A")
	gitT(t, "commit", "-q", "-m", "feat(release): wait on CI")
	ws, _ := os.Getwd()
	if got := firstCommitSubject(ws, "main", "efk/t1"); got != "feat(release): wait on CI" {
		t.Fatalf("%q", got)
	}
}
