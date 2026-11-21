package cli

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

func TestNormaliseOrigin(t *testing.T) {
	for in, want := range map[string]string{
		"https://github.com/o/n":          "o/n",
		"https://github.com/o/n.git":      "o/n",
		"git@github.com:o/n.git":          "o/n",
		"git@github.com:o/n":              "o/n",
		"ssh://git@github.com/o/n.git":    "o/n",
		"ssh://git@github.com/O/N\n":      "O/N",
		"https://gitlab.com/o/n.git":      "",
		"/tmp/bare":                       "",
		"https://github.com/o":            "",
		"https://github.com/o/n/x.git":    "",
		"":                                "",
		"git@github.com:o/my.repo.git":    "o/my.repo",
		"https://evil.com/github.com/o/n": "",
	} {
		if got := normaliseOrigin(in); got != want {
			t.Errorf("%q: %q want %q", in, got, want)
		}
	}
}

func supGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	c := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always"}, args...)...)
	b, err := c.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, b)
	}
	return strings.TrimSpace(string(b))
}

// supFixture builds a bare "origin" and a clone whose origin URL is https://github.com/o/r.git
// (rewritten to the bare via insteadOf). base files are committed on main; then onBranch edits
// the efk/t1 branch and onMain edits main (pushed). Returns clone dir and the branch head.
func supFixture(t *testing.T, base map[string]string, onBranch, onMain func(dir string)) (string, string) {
	t.Helper()
	root := t.TempDir()
	bare := filepath.Join(root, "b.git")
	supGit(t, root, "init", "-q", "--bare", "-b", "main", bare)
	dir := filepath.Join(root, "c")
	supGit(t, root, "init", "-q", "-b", "main", dir)
	supGit(t, dir, "remote", "add", "origin", "https://github.com/o/r.git")
	supGit(t, dir, "config", "url."+bare+".insteadOf", "https://github.com/o/r.git")
	supGit(t, dir, "config", "protocol.file.allow", "always")
	for p, c := range base {
		writeF(t, dir, p, c)
	}
	writeF(t, dir, "README", "r")
	supGit(t, dir, "add", "-A")
	supGit(t, dir, "commit", "-q", "-m", "base")
	supGit(t, dir, "push", "-q", "origin", "main")
	supGit(t, dir, "checkout", "-q", "-b", "efk/t1")
	onBranch(dir)
	supGit(t, dir, "add", "-A")
	supGit(t, dir, "commit", "-q", "--allow-empty", "-m", "branch")
	h := supGit(t, dir, "rev-parse", "HEAD")
	supGit(t, dir, "checkout", "-q", "main")
	if onMain != nil {
		onMain(dir)
		supGit(t, dir, "add", "-A")
		supGit(t, dir, "commit", "-q", "--allow-empty", "-m", "main")
		supGit(t, dir, "push", "-q", "origin", "main")
	}
	supGit(t, dir, "reset", "-q", "--hard", h) // local main no longer matters: origin/main is fetched
	return dir, h
}

func writeF(t *testing.T, dir, p, c string) {
	t.Helper()
	full := filepath.Join(dir, p)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(c), 0o644); err != nil {
		t.Fatal(err)
	}
}

func rmF(t *testing.T, dir, p string) {
	t.Helper()
	if err := os.Remove(filepath.Join(dir, p)); err != nil {
		t.Fatal(err)
	}
}

func supIn(dir, h string) supersedeInput {
	return supersedeInput{Dir: dir, Repo: "o/r", Base: "main", BoundBase: "main", VerifiedSHA: h, HeadRefOid: h}
}

func TestSupersededClassification(t *testing.T) {
	base := map[string]string{"a.go": "package a\n", "d.txt": "d\n", "old.txt": "old content\n"}
	for _, c := range []struct {
		name   string
		branch func(*testing.T, string)
		main   func(*testing.T, string)
		want   bool
	}{
		{"exact duplicate", func(t *testing.T, d string) { writeF(t, d, "a.go", "package a\n// x\n"); writeF(t, d, "n.go", "n") },
			func(t *testing.T, d string) {
				writeF(t, d, "a.go", "package a\n// x\n")
				writeF(t, d, "n.go", "n")
				writeF(t, d, "other", "o")
			}, true},
		{"partial overlap", func(t *testing.T, d string) { writeF(t, d, "a.go", "package a\n// x\n"); writeF(t, d, "n.go", "n") },
			func(t *testing.T, d string) { writeF(t, d, "a.go", "package a\n// x\n") }, false},
		{"whitespace-only diff", func(t *testing.T, d string) { writeF(t, d, "a.go", "package a\n// x\n") },
			func(t *testing.T, d string) { writeF(t, d, "a.go", "package a\n//  x\n") }, false},
		{"comment-only diff", func(t *testing.T, d string) { writeF(t, d, "a.go", "package a\n// x\n") },
			func(t *testing.T, d string) { writeF(t, d, "a.go", "package a\n// y\n") }, false},
		{"mode-only", func(t *testing.T, d string) {
			writeF(t, d, "a.go", "package a\n// x\n")
			_ = os.Chmod(filepath.Join(d, "a.go"), 0o755)
		}, func(t *testing.T, d string) { writeF(t, d, "a.go", "package a\n// x\n") }, false},
		{"deleted both", func(t *testing.T, d string) { rmF(t, d, "d.txt") }, func(t *testing.T, d string) { rmF(t, d, "d.txt") }, true},
		{"deleted one side", func(t *testing.T, d string) { rmF(t, d, "d.txt") }, func(t *testing.T, d string) { writeF(t, d, "other", "o") }, false},
		{"rename both", func(t *testing.T, d string) { rmF(t, d, "old.txt"); writeF(t, d, "new.txt", "old content\n") },
			func(t *testing.T, d string) { rmF(t, d, "old.txt"); writeF(t, d, "new.txt", "old content\n") }, true},
		{"rename only new path on base", func(t *testing.T, d string) { rmF(t, d, "old.txt"); writeF(t, d, "new.txt", "old content\n") },
			func(t *testing.T, d string) { writeF(t, d, "new.txt", "old content\n") }, false},
		{"empty F", func(t *testing.T, d string) {}, func(t *testing.T, d string) { writeF(t, d, "other", "o") }, false},
		{"pathspec magic dup", func(t *testing.T, d string) {
			writeF(t, d, ":(literal)foo", "1")
			writeF(t, d, "*.go", "2")
			writeF(t, d, "[a]", "3")
		}, func(t *testing.T, d string) {
			writeF(t, d, ":(literal)foo", "1")
			writeF(t, d, "*.go", "2")
			writeF(t, d, "[a]", "3")
		}, true},
		{"pathspec magic: glob name differs, a.go matches", func(t *testing.T, d string) { writeF(t, d, "*.go", "2"); writeF(t, d, "a", "z") },
			func(t *testing.T, d string) { writeF(t, d, "a", "z") }, false},
		{"pathspec magic: [a] differs, a same", func(t *testing.T, d string) { writeF(t, d, "[a]", "3"); writeF(t, d, "a", "z") },
			func(t *testing.T, d string) { writeF(t, d, "a", "z"); writeF(t, d, "[a]", "4") }, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir, h := supFixture(t, base, func(d string) { c.branch(t, d) }, func(d string) { c.main(t, d) })
			if got := superseded(context.Background(), supIn(dir, h)); got != c.want {
				t.Fatalf("got %v want %v", got, c.want)
			}
		})
	}
}

func TestSupersededFailsClosed(t *testing.T) {
	dup := func(d string) { writeF(t, d, "n.go", "n") }
	dir, h := supFixture(t, nil, dup, dup)
	ctx := context.Background()
	if !superseded(ctx, supIn(dir, h)) {
		t.Fatal("baseline duplicate must be superseded")
	}
	for name, mut := range map[string]func(*supersedeInput){
		"empty verified sha":   func(i *supersedeInput) { i.VerifiedSHA, i.HeadRefOid = "", "" },
		"headRefOid mismatch":  func(i *supersedeInput) { i.HeadRefOid = strings.Repeat("0", 40) },
		"mismatched repo":      func(i *supersedeInput) { i.Repo = "o/other" },
		"base retargeted":      func(i *supersedeInput) { i.Base = "dev" },
		"fetch fails (no ref)": func(i *supersedeInput) { i.Base, i.BoundBase = "nope", "nope" },
	} {
		in := supIn(dir, h)
		mut(&in)
		if superseded(ctx, in) {
			t.Errorf("%s: superseded", name)
		}
	}
	if !superseded(ctx, supersedeInput{Dir: dir, Repo: "O/R", Base: "main", BoundBase: "main", VerifiedSHA: h, HeadRefOid: h}) {
		t.Error("repo compare must be case-insensitive")
	}
	supGit(t, dir, "config", "remote.origin.url", "https://example.com/o/r.git")
	if superseded(ctx, supIn(dir, h)) {
		t.Error("non-github origin")
	}
	supGit(t, dir, "config", "remote.origin.url", "https://github.com/o/r.git")
	supGit(t, dir, "config", "url."+filepath.Join(t.TempDir(), "gone")+".insteadOf", "https://github.com/o/r.git")
	supGit(t, dir, "config", "--unset-all", "url."+filepath.Join(filepath.Dir(dir), "b.git")+".insteadOf")
	if superseded(ctx, supIn(dir, h)) {
		t.Error("fetch failure must fail closed")
	}
}

// parkViewHead is parkView with a base and headRefOid.
func parkViewHead(base, head string) string {
	return `if [ "$2" = view ]; then echo '{"baseRefName":"` + base + `","headRefOid":"` + head + `","mergeable":"CONFLICTING","state":"OPEN","statusCheckRollup":` + doneRollup + `}'; exit 0; fi`
}

// releaseSupSetup runs releaseSetup in a repo whose origin is github.com/o/r (a local bare) and
// whose main already carries the verified change when dup is true.
func releaseSupSetup(t *testing.T, dup bool) string {
	t.Helper()
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n"+sdlcCfg)
	ws, _ := os.Getwd()
	base := gitT(t, "rev-parse", "HEAD")
	writeF(t, ws, "feature.txt", "f\n")
	commitAll(t)
	h := gitT(t, "rev-parse", "HEAD")
	reg := effect.NewRegistry()
	if err := sdlc.Register(reg, nil); err != nil {
		t.Fatal(err)
	}
	Register("release", Release(reg, sdlc.PRGates{}))
	Register("pending", Pending(reg))
	seedClaimTier(t, "tok-1", "AUTO")
	writeResult(t, "r1", `{"summary":"s","pr":{"repo":"o/r","number":7,"head_sha":"`+h+`"}}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	bare := filepath.Join(t.TempDir(), "b.git")
	supGit(t, ws, "init", "-q", "--bare", "-b", "main", bare)
	supGit(t, ws, "remote", "add", "origin", "https://github.com/o/r.git")
	supGit(t, ws, "config", "url."+bare+".insteadOf", "https://github.com/o/r.git")
	supGit(t, ws, "config", "protocol.file.allow", "always")
	supGit(t, ws, "checkout", "-q", "-b", "basemain", base)
	if dup { // the same change landed on main as a different commit
		writeF(t, ws, "feature.txt", "f\n")
	} else {
		writeF(t, ws, "feature.txt", "other\n")
	}
	writeF(t, ws, "unrelated.txt", "u")
	supGit(t, ws, "add", "-A")
	supGit(t, ws, "commit", "-q", "-m", "main moved")
	supGit(t, ws, "push", "-q", "origin", "HEAD:refs/heads/main")
	supGit(t, ws, "checkout", "-q", h)
	return h
}

func TestReleaseParksSuperseded(t *testing.T) {
	h := releaseSupSetup(t, true)
	fakeGHBin(t, parkViewHead("main", h))
	cc, _, e := run(t, nil, "release", "t1")
	if cc == 0 || !strings.Contains(e, "PR_SUPERSEDED") || !strings.Contains(e, `already on base; efk cancel \u003ctask\u003e and close the PR`) {
		t.Fatalf("%d %s", cc, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusBlockedHuman || tk.LastError != "PR_SUPERSEDED" {
		t.Fatalf("%+v", tk)
	}
	if cc, _, e := run(t, nil, "unblock", "t1"); cc != 0 || task(t, "t1").Status != board.StatusQueued {
		t.Fatalf("%d %s", cc, e)
	}
}

func TestReleaseConflictNotDuplicate(t *testing.T) {
	h := releaseSupSetup(t, false)
	fakeGHBin(t, parkViewHead("main", h))
	if cc, _, e := run(t, nil, "release", "t1"); cc == 0 || !strings.Contains(e, "PR_CONFLICT") {
		t.Fatalf("%d %s", cc, e)
	}
}

// The second gh view (prState) reports a different base than the one bound at proposal.
func TestReleaseBaseRetargetKeepsConflict(t *testing.T) {
	h := releaseSupSetup(t, true)
	fakeGHBin(t, `if [ "$2" = view ]; then if [ -f "$0.n" ]; then echo '{"baseRefName":"dev","headRefOid":"`+h+`","mergeable":"CONFLICTING","state":"OPEN","statusCheckRollup":[]}'; else touch "$0.n"; echo '{"baseRefName":"main","headRefOid":"`+h+`","mergeable":"CONFLICTING","state":"OPEN","statusCheckRollup":[]}'; fi; exit 0; fi`)
	if cc, _, e := run(t, nil, "release", "t1"); cc == 0 || !strings.Contains(e, "PR_CONFLICT") {
		t.Fatalf("%d %s", cc, e)
	}
}

func TestReleaseThirdConflictParkSaysRedone(t *testing.T) {
	releaseSetup(t, "AUTO")
	for i := 1; i <= 3; i++ {
		fakeGHBin(t, parkView("CONFLICTING", "OPEN", doneRollup))
		cc, _, e := run(t, nil, "release", "t1")
		if cc == 0 || !strings.Contains(e, "PR_CONFLICT") {
			t.Fatalf("%d: %d %s", i, cc, e)
		}
		if got := strings.Contains(e, "redone 2 times; consider efk cancel"); got != (i == 3) {
			t.Fatalf("park %d: %s", i, e)
		}
		if i == 3 {
			break
		}
		if cc, _, e := run(t, nil, "unblock", "t1"); cc != 0 {
			t.Fatal(e)
		}
		reverify(t, i+1)
	}
}

// reverify takes an unblocked (queued) t1 through claim, submit and verify again as run r<n>.
func reverify(t *testing.T, n int) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	tok := fmt.Sprintf("tok-%d", n)
	run_ := fmt.Sprintf("r%d", n)
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "test"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: run_}, WorkerTokenSHA256: worker.TokenSHA(tok)})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close(ctx)
	// A redo is a new commit: verify refuses the SHA that already parked PR_CONFLICT.
	_ = os.WriteFile(fmt.Sprintf("redo%d.txt", n), []byte("x\n"), 0o644)
	commitAll(t)
	writeResult(t, run_, `{"summary":"s","pr":{"repo":"o/r","number":7,"head_sha":"`+gitT(t, "rev-parse", "HEAD")+`"}}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": tok}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
}
