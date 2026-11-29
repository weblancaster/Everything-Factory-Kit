package discover

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
)

// underCheckout reports the checkout (a .git entry in dir or any parent) that dir lies in, or "".
func underCheckout(dir string) string {
	for p := filepath.Clean(dir); ; p = filepath.Dir(p) {
		if _, err := os.Stat(filepath.Join(p, ".git")); err == nil {
			return p
		}
		if filepath.Dir(p) == p {
			return ""
		}
	}
}

// plainDir is a folder with no .git in it or in any parent. DomainsFor walks up like `git rev-parse
// --is-inside-work-tree`, so a TMPDIR inside a checkout would make every temp dir look like part of a
// code factory: then the folder is a path that does not exist, directly under the filesystem root,
// which no checkout holds and which DomainsFor and discover only read. Tests that write into it use
// t.TempDir (their answer does not depend on what lies above it).
func plainDir(t *testing.T) string {
	t.Helper()
	d := t.TempDir()
	if underCheckout(d) == "" {
		return d
	}
	missing := filepath.Join(string(filepath.Separator), "efk-plain-folder-for-tests", filepath.Base(d))
	if p := underCheckout(missing); p != "" {
		t.Skipf("%s is inside a git checkout (%s), and so is %s", missing, p, d)
	}
	return missing
}

// AC-8: the domains discover recommends for are the older intent's packs, else sdlc when the
// folder is inside a git checkout (a .git in it or in any parent, dir or file), else none.
func TestDomainsFor(t *testing.T) {
	gitDir := func(t *testing.T) string {
		d := t.TempDir()
		if err := os.Mkdir(filepath.Join(d, ".git"), 0o755); err != nil {
			t.Fatal(err)
		}
		return d
	}
	for _, c := range []struct {
		name  string
		packs []string
		root  func(t *testing.T) string
		want  []string
	}{
		{"an older intent's packs", []string{"x"}, plainDir, []string{"x"}},
		{"an older intent's packs win over a checkout", []string{"x"}, gitDir, []string{"x"}},
		{"packless in a checkout", nil, gitDir, []string{"sdlc"}},
		{"packless, .git is a file (worktree)", nil, func(t *testing.T) string {
			d := t.TempDir()
			if err := os.WriteFile(filepath.Join(d, ".git"), []byte("gitdir: /elsewhere\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			return d
		}, []string{"sdlc"}},
		{"packless in a folder inside a checkout", nil, func(t *testing.T) string {
			d := gitDir(t)
			sub := filepath.Join(d, "sub", "dir")
			if err := os.MkdirAll(sub, 0o755); err != nil {
				t.Fatal(err)
			}
			return sub
		}, []string{"sdlc"}},
		{"packless in a plain folder", nil, plainDir, nil},
		{"empty packs in a plain folder", []string{}, plainDir, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := DomainsFor(intentFor(c.packs, "g"), c.root(t)); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("got %#v, want %#v", got, c.want)
			}
		})
	}
}

// AC-8: a packless intent in a plain folder (no .git, no toolchain file) gets no recommendation of
// any kind, even where every source offers something that matches the intent's own words: the
// catalogue needs a domain, skills are searched only on toolchain or pack words, and an MCP server
// needs a toolchain or pack anchor.
func TestRunPacklessPlainFolderRecommendsNothing(t *testing.T) {
	f := &fakeSrc{pages: map[string]string{mcpREADME: readme("- **[Cron](https://a.example)** — runs weekly jobs, ships reports")}}
	res := Run(context.Background(), intentFor(nil, "ship the weekly report"), plainDir(t), skillEnv(t, f, nil), nil)
	if len(res.Recommendations) != 0 {
		t.Fatalf("a plain folder got recommendations: %+v", res.Recommendations)
	}
	for u := range f.calls {
		if strings.HasPrefix(u, skillsSearchURL) {
			t.Errorf("skills.sh searched for the intent's words: %s", u)
		}
	}
}

// AC-8: the same packless intent inside a git checkout is a code factory's: the sdlc domain gives
// catalogue recommendations for it, found through the sdlc pack's search words.
func TestRunPacklessGitCheckoutRecommendsSDLC(t *testing.T) {
	d := t.TempDir()
	if err := os.Mkdir(filepath.Join(d, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	f := &fakeSrc{pages: map[string]string{mcpREADME: readme("- **[Cron](https://a.example)** — runs weekly jobs")}}
	res := Run(context.Background(), intentFor(nil, "ship the weekly report"), d, skillEnv(t, f, nil), nil)
	n := 0
	for _, r := range res.Recommendations {
		if r.Kind != "catalogue" {
			continue
		}
		n++
		if e, err := kit.Find(r.ID); err != nil || !slices.Contains(e.Domains, "sdlc") {
			t.Errorf("%s is no sdlc entry: %+v %v", r.ID, e.Domains, err)
		}
	}
	if n == 0 {
		t.Fatalf("a git checkout got no catalogue recommendation: %+v", res.Recommendations)
	}
	for _, w := range packTerms["sdlc"] {
		if !slices.Contains(res.Terms, w) {
			t.Errorf("terms %v lack the sdlc word %q", res.Terms, w)
		}
	}
}

// gitIn runs git in dir with no user or system config, no inherited GIT_* variables and a fixed
// identity. It returns the trimmed output and whether git succeeded.
func gitIn(t *testing.T, dir string, args ...string) (string, bool) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "GIT_") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	cmd.Env = append(cmd.Env, "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.com", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.com")
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err == nil
}

// AC-8, against the tool whose rule it copies: DomainsFor says sdlc for a packless intent exactly where
// `git rev-parse --is-inside-work-tree` says true, the check efk init --mode code applies: a checkout's
// root and its subfolders, a linked worktree's root and its subfolders (there .git is a file), and a
// plain folder.
func TestDomainsForAgreesWithGit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	repo := t.TempDir()
	for _, a := range [][]string{{"-c", "init.defaultBranch=main", "init", "-q"}, {"commit", "-q", "--allow-empty", "-m", "init"}} {
		if out, ok := gitIn(t, repo, a...); !ok {
			t.Fatalf("git %v: %s", a, out)
		}
	}
	wt := filepath.Join(t.TempDir(), "linked")
	if out, ok := gitIn(t, repo, "worktree", "add", "-q", "-b", "side", wt); !ok {
		t.Fatalf("git worktree add: %s", out)
	}
	if fi, err := os.Lstat(filepath.Join(wt, ".git")); err != nil || fi.IsDir() {
		t.Fatalf("a linked worktree's .git should be a file: %v %v", fi, err)
	}
	var dirs []string
	for _, root := range []string{repo, wt} {
		sub := filepath.Join(root, "a", "b")
		if err := os.MkdirAll(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		dirs = append(dirs, root, sub)
	}
	// A plain folder: git and DomainsFor agree on it wherever the temp root is.
	dirs = append(dirs, t.TempDir())
	for _, d := range dirs {
		inside, ok := gitIn(t, d, "rev-parse", "--is-inside-work-tree")
		var want []string
		if ok && inside == "true" {
			want = []string{"sdlc"}
		}
		if got := DomainsFor(intentFor(nil, "g"), d); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: DomainsFor %#v, git says inside-work-tree %q (ok %v)", d, got, inside, ok)
		}
	}
}
