package cli

import (
	"context"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// mergeSetup: an sdlc factory whose origin/main has base.txt; the task branch efk/t1 is checked
// out from it. Returns nothing; call commit + verify afterwards.
func mergeSetup(t *testing.T) {
	t.Helper()
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n"+sdlcCfg+"  base_branches: [main]\n")
	gitT(t, "branch", "-M", "main")
	_ = os.WriteFile("base.txt", []byte("one\n"), 0o644)
	commitAll(t)
	remote := t.TempDir()
	gitT(t, "init", "-q", "--bare", remote)
	gitT(t, "remote", "add", "origin", remote)
	gitT(t, "push", "-q", "origin", "main")
	gitT(t, "checkout", "-q", "-b", "efk/t1")
}

func verifyBranch(t *testing.T) eventlog.RunData {
	t.Helper()
	seedClaim(t, "tok-1")
	writeResult(t, "r1", `{"summary":"s","branch":"efk/t1"}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatalf("%s %s", out, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusVerifiedPass {
		t.Fatalf("gate result changed: %+v", tk)
	}
	return lastData(t, "verified_pass")
}

// AC-5: real git: a clean branch, a conflicting branch and a missing origin/<base>.
func TestVerifyMergeEvidenceRealGit(t *testing.T) {
	t.Run("clean", func(t *testing.T) {
		mergeSetup(t)
		_ = os.WriteFile("new.go", []byte("x\n"), 0o644)
		commitAll(t)
		d := verifyBranch(t)
		if d.MergeBase != "main" || d.MergeClean == nil || !*d.MergeClean || !reflect.DeepEqual(d.ChangedFiles, []string{"new.go"}) || d.MergeCheckedAt == "" {
			t.Fatalf("%+v", d)
		}
		if m := task(t, "t1").Merge; m == nil || m.Base != "main" || !*m.Clean {
			t.Fatalf("board merge %+v", m)
		}
	})
	t.Run("conflict", func(t *testing.T) {
		mergeSetup(t)
		_ = os.WriteFile("base.txt", []byte("branch\n"), 0o644)
		commitAll(t)
		gitT(t, "checkout", "-q", "main")
		_ = os.WriteFile("base.txt", []byte("main moved\n"), 0o644)
		commitAll(t)
		gitT(t, "push", "-q", "origin", "main")
		gitT(t, "checkout", "-q", "efk/t1")
		// An unresolved base conflict never reaches the gates (BASE_CONFLICT_UNRESOLVED).
		seedClaim(t, "tok-1")
		writeResult(t, "r1", `{"summary":"s","branch":"efk/t1"}`)
		if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
			t.Fatal(e)
		}
		unsetEnv(t, "EFK_WORKER_TOKEN")
		if c, _, e := run(t, nil, "verify", "t1"); c == 0 || !strings.Contains(e, "BASE_CONFLICT_UNRESOLVED") || !strings.Contains(e, "base.txt") {
			t.Fatalf("%d %s", c, e)
		}
		if d := lastData(t, "verified_fail"); d.ErrorCode != "BASE_CONFLICT_UNRESOLVED" {
			t.Fatalf("%+v", d)
		}
	})
	t.Run("missing base", func(t *testing.T) {
		mergeSetup(t)
		gitT(t, "remote", "remove", "origin")
		commitAll(t)
		d := verifyBranch(t)
		if d.MergeBase != "" || d.MergeClean != nil || d.ChangedFiles != nil || task(t, "t1").Merge != nil {
			t.Fatalf("%+v", d)
		}
	})
}

func stubMergeGit(t *testing.T, code int) *[][]string {
	t.Helper()
	calls := &[][]string{}
	old := mergeGit
	mergeGit = func(_ context.Context, _ string, args ...string) (string, int, error) {
		*calls = append(*calls, args)
		if args[0] == "diff" {
			return "b.go\na.go\n", 0, nil
		}
		var err error
		if code != 0 {
			err = errors.New("exit")
		}
		return "", code, err
	}
	t.Cleanup(func() { mergeGit = old })
	return calls
}

// AC-6: merge-tree exit 0 = clean, 1 = conflict, anything else = nil; verified_pass either way.
func TestVerifyMergeEvidenceStubbed(t *testing.T) {
	for code, want := range map[int]*bool{0: ptr(true), 1: ptr(false), 128: nil} {
		mergeSetup(t)
		commitAll(t)
		calls := stubMergeGit(t, code)
		d := verifyBranch(t)
		if (want == nil) != (d.MergeClean == nil) || (want != nil && *want != *d.MergeClean) {
			t.Fatalf("code %d: %+v", code, d)
		}
		if want != nil && !reflect.DeepEqual(d.ChangedFiles, []string{"a.go", "b.go"}) {
			t.Fatalf("code %d files %v", code, d.ChangedFiles)
		}
		if len(*calls) == 0 || (*calls)[0][0] != "merge-tree" || (*calls)[0][2] != "origin/main" {
			t.Fatalf("calls %v", *calls)
		}
	}
}

// A clean merge-tree but a failed diff must not report merges_clean (never "clean" on a git error).
func TestVerifyMergeEvidenceDiffFails(t *testing.T) {
	mergeSetup(t)
	commitAll(t)
	old := mergeGit
	mergeGit = func(_ context.Context, _ string, args ...string) (string, int, error) {
		if args[0] == "diff" {
			return "", 128, errors.New("exit")
		}
		return "", 0, nil
	}
	t.Cleanup(func() { mergeGit = old })
	d := verifyBranch(t)
	if d.MergeClean != nil || d.MergeBase != "" || d.ChangedFiles != nil || task(t, "t1").Merge != nil {
		t.Fatalf("diff failure reported evidence: %+v", d)
	}
	if lastData(t, "blocked_human").ErrorCode != "" {
		t.Fatal("parked")
	}
}

func ptr[T any](v T) *T { return &v }

// A worker-opened PR: the base is the PR's live base; a prBase error leaves the fields empty.
func TestVerifyMergeEvidencePRBase(t *testing.T) {
	for _, fail := range []bool{false, true} {
		mergeSetup(t)
		head := commitAll(t)
		calls := stubMergeGit(t, 0)
		old := prBaseFn
		prBaseFn = func(context.Context, *cfgEnv, *effect.Registry, string, int) (string, error) {
			if fail {
				return "", errors.New("gh down")
			}
			return "dev", nil
		}
		t.Cleanup(func() { prBaseFn = old })
		seedClaim(t, "tok-1")
		writeResult(t, "r1", `{"summary":"s","pr":{"repo":"o/r","number":7,"head_sha":"`+head+`"}}`)
		if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
			t.Fatal(e)
		}
		unsetEnv(t, "EFK_WORKER_TOKEN")
		if c, _, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
			t.Fatal(e)
		}
		d := lastData(t, "verified_pass")
		if fail && (d.MergeClean != nil || len(*calls) != 0) {
			t.Fatalf("prBase error: %+v", d)
		}
		if !fail && (d.MergeBase != "dev" || (*calls)[0][2] != "origin/dev") {
			t.Fatalf("pr base: %+v %v", d, *calls)
		}
	}
}

// A dependent whose dependency base is not allowed still passes, with no evidence and no park.
func TestVerifyDependentBadBaseStillPasses(t *testing.T) {
	releaseDependentSetup(t, "[main, dev]")
	releasedDep(t, "d0", "old")
	calls := stubMergeGit(t, 0)
	verifyDependent(t)
	if tk := task(t, "t1"); tk.Status != board.StatusVerifiedPass || tk.Merge != nil {
		t.Fatalf("%+v", tk)
	}
	if len(*calls) != 0 || lastData(t, "blocked_human").ErrorCode != "" {
		t.Fatalf("calls %v / parked", *calls)
	}
}

// evidenceBaseT evaluates evidenceBase for t1 with the effective config, as Verify does.
func evidenceBaseT(t *testing.T) (string, error) {
	t.Helper()
	ctx := context.Background()
	file, applied, _, err := (&cfgEnv{dir: ".factory"}).load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	eff, _, err := config.Effective(file, applied, nil)
	if err != nil {
		t.Fatal(err)
	}
	tk := task(t, "t1")
	return evidenceBase(boardOf(t), &tk, eff)
}
