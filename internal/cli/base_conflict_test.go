package cli

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// conflictRepo makes a bare origin with main (f.txt = "base") and a clone ws on efk/x.
func conflictRepo(t *testing.T) (ws, remote string) {
	t.Helper()
	remote = t.TempDir()
	gitIn(t, remote, "init", "-q", "--bare", "-b", "main")
	ws = filepath.Join(t.TempDir(), "ws")
	gitIn(t, ".", "clone", "-q", remote, ws)
	gitIn(t, ws, "checkout", "-q", "-b", "main")
	writeCommit(t, ws, "f.txt", "base\n")
	gitIn(t, ws, "push", "-q", "origin", "main")
	gitIn(t, ws, "checkout", "-q", "-b", "efk/x")
	return ws, remote
}

func writeCommit(t *testing.T, dir, file, body string) string {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, file), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	gitIn(t, dir, "add", "-A")
	gitIn(t, dir, "commit", "-qm", "c "+file)
	return gitIn(t, dir, "rev-parse", "HEAD")
}

// pushMain commits file=body on origin/main from a scratch clone.
func pushMain(t *testing.T, remote, file, body string) string {
	t.Helper()
	c := filepath.Join(t.TempDir(), "c")
	gitIn(t, ".", "clone", "-q", "-b", "main", remote, c)
	sha := writeCommit(t, c, file, body)
	gitIn(t, c, "push", "-q", "origin", "main")
	return sha
}

func TestBaseConflictHelper(t *testing.T) {
	ctx := context.Background()
	t.Run("clean ahead", func(t *testing.T) {
		ws, _ := conflictRepo(t)
		writeCommit(t, ws, "f.txt", "mine\n")
		if p, c, err := baseConflict(ctx, ws, "main"); err != nil || c || len(p) > 0 {
			t.Fatalf("%v %v %v", p, c, err)
		}
	})
	t.Run("behind no conflict", func(t *testing.T) {
		ws, remote := conflictRepo(t)
		writeCommit(t, ws, "f.txt", "mine\n")
		pushMain(t, remote, "other.txt", "x\n")
		if p, c, err := baseConflict(ctx, ws, "main"); err != nil || c || len(p) > 0 {
			t.Fatalf("%v %v %v", p, c, err)
		}
	})
	t.Run("conflicting", func(t *testing.T) {
		ws, remote := conflictRepo(t)
		writeCommit(t, ws, "f.txt", "mine\n")
		pushMain(t, remote, "f.txt", "theirs\n")
		head := gitIn(t, ws, "rev-parse", "HEAD")
		p, c, err := baseConflict(ctx, ws, "main")
		if err != nil || !c || !slices.Equal(p, []string{"f.txt"}) {
			t.Fatalf("%v %v %v", p, c, err)
		}
		if gitIn(t, ws, "rev-parse", "HEAD") != head || gitIn(t, ws, "status", "--porcelain") != "" {
			t.Fatal("check must not touch the worktree")
		}
	})
	t.Run("no origin or no base is not a conflict", func(t *testing.T) {
		ws, _ := conflictRepo(t)
		if p, c, err := baseConflict(ctx, ws, "nope"); err != nil || c || len(p) > 0 {
			t.Fatalf("absent base: %v %v %v", p, c, err)
		}
		gitIn(t, ws, "remote", "remove", "origin")
		if p, c, err := baseConflict(ctx, ws, "main"); err != nil || c || len(p) > 0 {
			t.Fatalf("no origin: %v %v %v", p, c, err)
		}
	})
	t.Run("fetch fail", func(t *testing.T) {
		ws, _ := conflictRepo(t)
		gitIn(t, ws, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "gone"))
		_, _, err := baseConflict(ctx, ws, "main")
		var ee *efkerr.Error
		if !errors.As(err, &ee) || ee.Code != "FETCH_FAILED" {
			t.Fatalf("%v", err)
		}
	})
}

// AC-1: the retry capsule names the base, its SHA and the conflicted paths.
func TestConflictPreambleCapsule(t *testing.T) {
	ctx := context.Background()
	ws, remote := conflictRepo(t)
	writeCommit(t, ws, "f.txt", "mine\n")
	if s := conflictPreamble(ctx, ws, "main", &bytes.Buffer{}); s != "" {
		t.Fatalf("clean branch got a section: %q", s)
	}
	if s := conflictPreamble(ctx, ws, "", &bytes.Buffer{}); s != "" {
		t.Fatalf("no base got a section: %q", s)
	}
	sha := pushMain(t, remote, "f.txt", "theirs\n")
	s := conflictPreamble(ctx, ws, "main", &bytes.Buffer{})
	for _, want := range []string{"## Base conflict (resolve first)", "origin/main", sha, "- f.txt", "git merge origin/main", "Never rebase or force-push"} {
		if !strings.Contains(s, want) {
			t.Fatalf("missing %q in:\n%s", want, s)
		}
	}
	// A fresh task branched from the current base has nothing to resolve.
	fresh := filepath.Join(t.TempDir(), "fresh")
	gitIn(t, ".", "clone", "-q", "-b", "main", remote, fresh)
	if s := conflictPreamble(ctx, fresh, "main", &bytes.Buffer{}); s != "" {
		t.Fatalf("fresh task got a section: %q", s)
	}
}

// verifyConflictSetup is a submitted task t1 whose workspace (cwd) is on efk/t1 with an origin
// main, sdlc applied. Gates always pass.
func verifyConflictSetup(t *testing.T) (remote string) {
	t.Helper()
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\nsdlc:\n  repos: [o/r]\n  base_branches: [main]\n")
	remote = t.TempDir()
	gitIn(t, remote, "init", "-q", "--bare", "-b", "main")
	gitT(t, "branch", "-M", "main")
	gitT(t, "remote", "add", "origin", remote)
	_ = os.WriteFile("f.txt", []byte("base\n"), 0o644)
	commitAll(t)
	gitT(t, "push", "-q", "origin", "main")
	gitT(t, "checkout", "-q", "-b", "efk/t1")
	_ = os.WriteFile("f.txt", []byte("mine\n"), 0o644)
	commitAll(t)
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	return remote
}

// AC-2: a HEAD that conflicts with origin/<base> never passes; resolving the merge does.
func TestVerifyRefusesBaseConflict(t *testing.T) {
	remote := verifyConflictSetup(t)
	pushMain(t, remote, "f.txt", "theirs\n")
	if c, _, e := run(t, nil, "verify", "t1"); c == 0 || !strings.Contains(e, "BASE_CONFLICT_UNRESOLVED") {
		t.Fatalf("%d %s", c, e)
	}
	d := lastData(t, "verified_fail")
	if d.ErrorCode != "BASE_CONFLICT_UNRESOLVED" || !strings.Contains(d.Message, "f.txt") || task(t, "t1").Status != board.StatusVerifiedFail {
		t.Fatalf("%+v %+v", d, task(t, "t1"))
	}
	if c, _, e := run(t, nil, "requeue", "t1"); c != 0 {
		t.Fatal(e)
	}
	_ = exec.Command("git", "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "origin/main").Run()
	_ = os.WriteFile("f.txt", []byte("mine\ntheirs\n"), 0o644)
	commitAll(t)
	seedReclaim(t, "tok-2")
	submitted(t, "tok-2", "r2")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

// AC-4: a clean, non-conflicting lag stays allowed.
func TestVerifyAllowsCleanLag(t *testing.T) {
	remote := verifyConflictSetup(t)
	pushMain(t, remote, "other.txt", "x\n")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

// Fetch failure fails closed.
func TestVerifyBaseFetchFailsClosed(t *testing.T) {
	verifyConflictSetup(t)
	gitT(t, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "gone"))
	if c, _, e := run(t, nil, "verify", "t1"); c == 0 || !strings.Contains(e, "FETCH_FAILED") {
		t.Fatalf("%d %s", c, e)
	}
	if task(t, "t1").Status != board.StatusSubmitted {
		t.Fatalf("%+v", task(t, "t1"))
	}
}

// AC-3: the SHA that already parked PR_CONFLICT is never verified again.
func TestVerifyRefusesSHAParkedAsConflict(t *testing.T) {
	verifyConflictSetup(t)
	head := gitT(t, "rev-parse", "HEAD")
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	ref := eventlog.TaskRef{TaskID: "t1", RunID: "r1"}
	for _, ev := range []struct {
		typ string
		d   eventlog.RunData
	}{
		{"verified_pass", eventlog.RunData{TaskRef: ref, GateStatus: "pass", VerifiedSHA: head}},
		{"blocked_human", eventlog.RunData{TaskRef: ref, ErrorCode: "PR_CONFLICT", Message: "PR #5 conflicts"}},
		{"unblocked", eventlog.RunData{TaskRef: ref}},
	} {
		if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
			_, err := tx.Emit(ev.typ, ev.d)
			return err
		}); err != nil {
			t.Fatalf("%s: %v", ev.typ, err)
		}
	}
	_ = s.Close(ctx)
	seedReclaim(t, "tok-2")
	submitted(t, "tok-2", "r2")
	if c, _, e := run(t, nil, "verify", "t1"); c == 0 || !strings.Contains(e, "no new commit since the last PR_CONFLICT") {
		t.Fatalf("%d %s", c, e)
	}
	if d := lastData(t, "verified_fail"); d.ErrorCode != "BASE_CONFLICT_UNRESOLVED" {
		t.Fatalf("%+v", d)
	}
}
