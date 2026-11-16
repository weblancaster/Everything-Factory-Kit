package cli

import (
	"context"
	_ "embed"
	"errors"
	"flag"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

//go:embed templates/sdlc.efk.yaml
var sdlcTemplate string

// GitignoreLines are what `efk init` appends: runtime state stays out of git.
var GitignoreLines = []string{".factory/", ".worktrees/"}

var ghRemote = regexp.MustCompile(`github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$`)

// Init implements `efk init [--dir D]`: scaffold <dir>/efk.yaml from the embedded sdlc template
// (repo + base branch detected from git) and add the runtime dirs to .gitignore. Refuses when the
// factory dir already exists.
func Init(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	test := fs.String("test", "", "gate command (default: detected: make test | go test ./... | npm test)")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return efkerr.New("USAGE", "efk init [--dir D] [--test CMD]")
	}
	d := filepath.Clean(*dir)
	if _, err := os.Stat(d); err == nil {
		return efkerr.New("FACTORY_EXISTS", d+" already exists; edit "+filepath.Join(d, "efk.yaml")+" and run `efk apply`")
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	root, _ := filepath.Abs(".")
	repo, base := detectRepo(), detectBase()
	if *test == "" {
		*test = detectTest()
	}
	body := strings.NewReplacer("{{NAME}}", yamlScalar(filepath.Base(root)), "{{REPO}}", repo, "{{BASE}}", base, "{{TEST}}", *test).Replace(sdlcTemplate)
	if repo == "" {
		body = strings.Replace(body, "repos: []", "repos: []  # add owner/repo (no github.com origin found)", 1)
	}
	if err := os.MkdirAll(d, 0o755); err != nil {
		return err
	}
	cfg := filepath.Join(d, "efk.yaml")
	if err := os.WriteFile(cfg, []byte(body), 0o644); err != nil {
		return err
	}
	added, err := appendGitignore(".gitignore", GitignoreLines)
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"config": cfg, "repo": repo, "base": base, "gitignore_added": added,
		"next": "review " + cfg + ", then: efk apply; efk plan add <plan.md>; efk daemon --once"})
}

func yamlScalar(s string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

func gitOut(args ...string) string { return gitOutIn(".", args...) }

func gitOutIn(dir string, args ...string) string {
	b, err := exec.CommandContext(context.Background(), "git", append([]string{"-C", dir}, args...)...).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func detectRepo() string {
	if m := ghRemote.FindStringSubmatch(gitOut("config", "--get", "remote.origin.url")); m != nil {
		return m[1]
	}
	return ""
}

func detectBase() string {
	if b := strings.TrimPrefix(gitOut("symbolic-ref", "--short", "refs/remotes/origin/HEAD"), "origin/"); b != "" {
		return b
	}
	if b := gitOut("symbolic-ref", "--short", "HEAD"); b != "" {
		return b
	}
	return "main"
}

func detectTest() string {
	for _, c := range []struct{ file, cmd string }{{"Makefile", "make test"}, {"go.mod", "go test ./..."}, {"package.json", "npm test"}, {"Cargo.toml", "cargo test"}} {
		if _, err := os.Stat(c.file); err == nil {
			return c.cmd
		}
	}
	return "true  # replace with your test command"
}

// appendGitignore adds each missing line, returning those it added.
func appendGitignore(path string, lines []string) ([]string, error) {
	cur, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	have := map[string]bool{}
	for _, l := range strings.Split(string(cur), "\n") {
		have[strings.TrimSpace(l)] = true
	}
	var add []string
	for _, l := range lines {
		if !have[l] && !have[strings.TrimSuffix(l, "/")] {
			add = append(add, l)
		}
	}
	if len(add) == 0 {
		return []string{}, nil
	}
	s := string(cur)
	if s != "" && !strings.HasSuffix(s, "\n") {
		s += "\n"
	}
	s += "# efk runtime state\n" + strings.Join(add, "\n") + "\n"
	return add, os.WriteFile(path, []byte(s), 0o644)
}
