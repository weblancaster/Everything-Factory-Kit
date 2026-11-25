package cli

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	gotoken "go/token"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// gitCalls records the git invocations that reached gitExec; safe for concurrent use.
type gitCalls struct {
	mu    sync.Mutex
	calls [][]string
}

func (g *gitCalls) add(args []string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.calls = append(g.calls, slices.Clone(args))
}

func (g *gitCalls) n() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.calls)
}

func (g *gitCalls) list() [][]string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.Clone(g.calls)
}

// refuseGit replaces gitExec for the test with a stub that records each call and fails it
// without starting git.
func refuseGit(t *testing.T) *gitCalls {
	t.Helper()
	rec := &gitCalls{}
	old := gitExec
	gitExec = func(_ context.Context, _ string, _, _ io.Writer, args ...string) error {
		rec.add(args)
		return errors.New("git refused by test")
	}
	t.Cleanup(func() { gitExec = old })
	return rec
}

// One git seam: no file of package cli except gitexec.go starts git itself.
func TestGitSeamIsTheOnlyGitExec(t *testing.T) {
	fset := gotoken.NewFileSet()
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	var found []string
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, f, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			if pkg, ok := sel.X.(*ast.Ident); !ok || pkg.Name != "exec" {
				return true
			}
			arg := -1
			switch sel.Sel.Name {
			case "Command":
				arg = 0
			case "CommandContext":
				arg = 1
			}
			if arg < 0 || len(call.Args) <= arg {
				return true
			}
			if lit, ok := call.Args[arg].(*ast.BasicLit); ok && lit.Kind == gotoken.STRING {
				if v, _ := strconv.Unquote(lit.Value); v == "git" {
					found = append(found, fset.Position(call.Pos()).String())
				}
			}
			return true
		})
	}
	if len(found) != 1 || !strings.HasPrefix(found[0], "gitexec.go:") {
		t.Fatalf("git must be started only by gitExec in gitexec.go; found %v", found)
	}
}

// Every git helper goes through gitExec: with gitExec refusing, each one makes its git call
// there (and only there) and fails closed the way it always did on a git error.
func TestGitSeamRoutesEveryHelper(t *testing.T) {
	t.Chdir(t.TempDir())
	ctx := context.Background()
	for _, c := range []struct {
		name string
		want string // a git argument the helper's first call carries
		run  func(t *testing.T)
	}{
		{"gitOutIn", "symbolic-ref", func(t *testing.T) {
			if got := gitOutIn(".", "symbolic-ref", "--short", "HEAD"); got != "" {
				t.Fatalf("got %q", got)
			}
		}},
		{"gitIgnores", "check-ignore", func(t *testing.T) {
			if gitIgnores(".", ".factory/") {
				t.Fatal("ignored")
			}
		}},
		{"detectBase", "refs/remotes/origin/HEAD", func(t *testing.T) {
			if got := detectBase(); got != "main" {
				t.Fatalf("got %q", got)
			}
		}},
		{"cleanHead", "rev-parse", func(t *testing.T) {
			if _, err := cleanHead(ctx, "."); err == nil || !strings.Contains(err.Error(), "HEAD_MOVED") {
				t.Fatalf("err %v", err)
			}
		}},
		{"baseConflict", "remote", func(t *testing.T) {
			if paths, conflicted, err := baseConflict(ctx, ".", "main"); conflicted || err != nil || paths != nil {
				t.Fatalf("%v %v %v", paths, conflicted, err)
			}
		}},
		{"superseded", "config", func(t *testing.T) {
			if superseded(ctx, supersedeInput{Dir: ".", Repo: "o/r", Base: "main", BoundBase: "main", VerifiedSHA: "abc", HeadRefOid: "abc"}) {
				t.Fatal("superseded")
			}
		}},
		{"efkWorktrees", "worktree", func(t *testing.T) {
			if ws := efkWorktrees(); ws != nil {
				t.Fatal(ws)
			}
		}},
		{"dirtyCount", "status", func(t *testing.T) {
			if n := dirtyCount("."); n != 0 {
				t.Fatal(n)
			}
		}},
		{"efkBranches", "for-each-ref", func(t *testing.T) {
			if bs := efkBranches(); bs != nil {
				t.Fatal(bs)
			}
		}},
		{"unpushed", "rev-parse", func(t *testing.T) {
			if n := unpushed("efk/x", "main"); n != -1 {
				t.Fatal(n)
			}
		}},
		{"execTeardown", "worktree", func(t *testing.T) {
			as := []teardownAction{{Op: "remove_worktree", Path: ".worktrees/gone"}, {Op: "delete_branch", Path: "efk/gone"}}
			if err := execTeardown(".factory", as, true); err != nil {
				t.Fatal(err)
			}
		}},
		{"diagGitConfig", "config", func(t *testing.T) {
			if got := diagGitConfig("--get-all", "credential.helper"); got != "" {
				t.Fatalf("got %q", got)
			}
		}},
		{"gitRun", "status", func(t *testing.T) {
			if _, err := gitRunExec("git", "status", "--porcelain"); err == nil {
				t.Fatal("no error")
			}
		}},
		{"mergeGit", "merge-tree", func(t *testing.T) {
			if _, code, err := mergeGit(ctx, ".", "merge-tree", "--write-tree", "a", "b"); code != -1 || err == nil {
				t.Fatalf("code %d err %v", code, err)
			}
		}},
		{"gitToplevel", "rev-parse", func(t *testing.T) {
			if _, err := gitToplevel(); err == nil {
				t.Fatal("no error")
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			rec := refuseGit(t)
			c.run(t)
			calls := rec.list()
			if len(calls) == 0 {
				t.Fatal("no git call reached gitExec")
			}
			if !slices.Contains(calls[0], c.want) {
				t.Fatalf("first call %v lacks %q", calls[0], c.want)
			}
		})
	}
}

// The seam keeps each caller's output contract: gitOutput is stdout only, gitCombined adds stderr,
// gitRun keeps `status` stdout-only, and exit codes still surface as *exec.ExitError.
func TestGitSeamOutputs(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git")
	}
	dir := t.TempDir()
	t.Chdir(dir)
	gitT(t, "init", "-q", "-b", "main")
	_ = os.WriteFile("f.txt", []byte("x\n"), 0o644)
	ctx := context.Background()
	out, err := gitOutput(ctx, "", "rev-parse", "--verify", "no-such-ref")
	var ee *exec.ExitError
	if !errors.As(err, &ee) || ee.ExitCode() == 0 || len(out) != 0 {
		t.Fatalf("gitOutput: %q %v", out, err)
	}
	if out, err := gitCombined(ctx, "", "rev-parse", "--verify", "no-such-ref"); err == nil || !strings.Contains(string(out), "fatal") {
		t.Fatalf("gitCombined: %q %v", out, err)
	}
	if out, err := gitRunExec("git", "status", "--porcelain"); err != nil || strings.TrimSpace(string(out)) != "?? f.txt" {
		t.Fatalf("gitRun status: %q %v", out, err)
	}
	if out, err := gitRunExec("git", "-C", dir, "rev-parse", "--verify", "no-such-ref"); err == nil || !strings.Contains(string(out), "fatal") {
		t.Fatalf("gitRun combined: %q %v", out, err)
	}
	if out, err := gitOutput(ctx, dir, "status", "--porcelain"); err != nil || strings.TrimSpace(string(out)) != "?? f.txt" {
		t.Fatalf("gitOutput in dir: %q %v", out, err)
	}
	if _, code, err := mergeGit(ctx, dir, "rev-parse", "--verify", "no-such-ref"); code != 128 || err == nil {
		t.Fatalf("mergeGit code %d %v", code, err)
	}
	// No origin remote is not a conflict (the remote lookup fails; nothing else runs).
	if paths, conflicted, err := baseConflict(ctx, dir, "main"); err != nil || conflicted || paths != nil {
		t.Fatalf("baseConflict: %v %v %v", paths, conflicted, err)
	}
}
