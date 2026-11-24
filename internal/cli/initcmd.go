package cli

import (
	"context"
	"errors"
	"flag"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/compile"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
)

// GitignoreLines are what `efk init` appends: runtime state stays out of git.
var GitignoreLines = []string{".factory/", ".worktrees/"}

// Init implements `efk init [--dir D] [--test CMD] [--from-intent F]`: compile <dir>/efk.yaml
// from the intent written by `efk interview done` (default <dir>/intent.yaml; refused with
// INTENT_UNRECORDED unless <dir>/blobs holds those exact bytes) plus what it detects — harnesses on PATH (planner,
// engineer, an independent reviewer), gates from Makefile/package.json/go.mod, the GitHub repo
// from origin — and add the runtime dirs to .gitignore. Only installed packs compile; others
// fail with PACK_NOT_AVAILABLE. Refuses when <dir>/efk.yaml already exists.
func Init(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		fs := flag.NewFlagSet("init", flag.ContinueOnError)
		fs.SetOutput(errw)
		dir := dirFlag(fs)
		test := fs.String("test", "", "test gate command (default: detected from Makefile | package.json | go.mod)")
		from := fs.String("from-intent", "", "intent written by efk interview done (default <dir>/intent.yaml)")
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk init [--dir D] [--test CMD] [--from-intent FILE]  (run `efk interview` first)")
		}
		d := filepath.Clean(*dir)
		cfg := filepath.Join(d, "efk.yaml")
		if _, err := os.Stat(cfg); err == nil {
			return efkerr.New("FACTORY_EXISTS", cfg+" already exists; edit it and run `efk apply`")
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		src := *from
		if src == "" {
			src = filepath.Join(d, "intent.yaml")
		}
		intent, err := os.ReadFile(src)
		if errors.Is(err, os.ErrNotExist) {
			return efkerr.New("INTENT_REQUIRED", "no "+src+": interview the human first (efk interview start … efk interview done)")
		} else if err != nil {
			return efkerr.New("INTENT_INVALID", err.Error())
		}
		if _, err := (eventlog.Blobs{Dir: filepath.Join(d, "blobs", "sha256")}).Get(sha256Hex(intent)); err != nil {
			return efkerr.New("INTENT_UNRECORDED", src+" was not written by `efk interview done` in "+d)
		}
		in, err := interview.ParseIntent(intent)
		if err != nil {
			return err
		}
		caller := callerHarness()
		in.Harnesses = preferCaller(in.Harnesses, caller)
		root, _ := filepath.Abs(".")
		env := compile.Env{Installed: installedPacks(reg), LookPath: exec.LookPath, Root: root, Name: filepath.Base(root),
			Origin: gitOut("config", "--get", "remote.origin.url"), Base: detectBase(), Test: *test, ListModels: listModels}
		body, err := compile.Compile(in, env)
		if err != nil {
			return err
		}
		if err := kitGate(d, intent); err != nil {
			return err
		}
		paths, err := writeFactory(d, cfg, body, compile.WorkflowPlans(in))
		if err != nil {
			return err
		}
		added, err := appendGitignore(".gitignore", GitignoreLines)
		if err != nil {
			return err
		}
		picked := compile.DetectHarnesses(in.Harnesses, env.LookPath)
		res := map[string]any{"config": cfg, "repo": compile.Repo(env.Origin), "base": env.Base, "gitignore_added": added,
			"harnesses": picked, "detected_harness": caller, "gates": compile.DetectGates(root),
			"next": "review " + cfg + " with the human; setup ends here. Apply, plans and the daemon only when the human asks."}
		if len(paths) > 0 {
			res["workflow_plans"] = paths
			res["next"] = "review " + cfg + " with the human; setup ends here. When the human asks: efk apply; efk plan add " + paths[0] +
				"; later parts only after the human finished their step (see each file's context); efk daemon --once"
		}
		if caller != "" && !slices.Contains(picked, caller) {
			using := "no supported harness on PATH, see " + cfg
			if len(picked) > 0 {
				using = "using " + picked[0]
			}
			res["harness_note"] = caller + " detected but not on PATH; " + using
		}
		if in.Pack["sdlc"]["repo"] != "" {
			res["repo"] = in.Pack["sdlc"]["repo"]
		}
		return writeJSON(out, res)
	}
}

// writeFactory writes the workflow plan templates, then efk.yaml last. It refuses (FACTORY_EXISTS)
// before touching anything when a template destination exists; on any later error it removes
// every file this run created. It returns the template paths, sorted.
func writeFactory(d, cfg string, body []byte, plans map[string][]byte) ([]string, error) {
	wd := filepath.Join(d, "workflows")
	names := make([]string, 0, len(plans))
	for n := range plans {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		p := filepath.Join(wd, n)
		if _, err := os.Lstat(p); err == nil {
			return nil, efkerr.New("FACTORY_EXISTS", p+" already exists; edit or delete it, then rerun")
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	if err := os.MkdirAll(d, 0o755); err != nil {
		return nil, err
	}
	var made []string
	fail := func(err error) ([]string, error) {
		for _, p := range made {
			_ = os.Remove(p)
		}
		return nil, err
	}
	var paths []string
	if len(names) > 0 {
		if err := os.MkdirAll(wd, 0o755); err != nil {
			return fail(err)
		}
		for _, n := range names {
			tmp := filepath.Join(wd, "."+n+".tmp")
			made = append(made, tmp)
			if err := os.WriteFile(tmp, plans[n], 0o644); err != nil {
				return fail(err)
			}
		}
		for _, n := range names {
			p := filepath.Join(wd, n)
			if err := os.Rename(filepath.Join(wd, "."+n+".tmp"), p); err != nil {
				return fail(err)
			}
			made = append(made, p)
			paths = append(paths, p)
		}
	}
	if err := os.WriteFile(cfg, body, 0o644); err != nil {
		return fail(err)
	}
	return paths, nil
}

// installedPacks lists the packs that registered effect kinds.
func installedPacks(reg *effect.Registry) []string {
	var ps []string
	for _, k := range reg.Kinds() {
		if k.Pack != "" && !slices.Contains(ps, k.Pack) {
			ps = append(ps, k.Pack)
		}
	}
	sort.Strings(ps)
	return ps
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

func detectBase() string {
	if b := strings.TrimPrefix(gitOut("symbolic-ref", "--short", "refs/remotes/origin/HEAD"), "origin/"); b != "" {
		return b
	}
	if b := gitOut("symbolic-ref", "--short", "HEAD"); b != "" {
		return b
	}
	return "main"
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
		if !have[l] && !have[strings.TrimSuffix(l, "/")] && !gitIgnores(filepath.Dir(path), l) {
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
	s += gitignoreHeader + "\n" + strings.Join(add, "\n") + "\n"
	return add, os.WriteFile(path, []byte(s), 0o644)
}

// listModels asks a harness which models it offers; only pi can list today (`pi --list-models`).
// Any failure returns nil, so the compiler falls back to its defaults.
func listModels(h string) []string {
	if h != "pi" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "pi", "--list-models").Output()
	if err != nil {
		return nil
	}
	return compile.ParsePiModels(string(out))
}

// gitIgnores reports whether git already ignores files inside dir entry l (e.g. via `.factory/*`).
// Outside a git repo, or on any git error, it says no and the line is added as before.
func gitIgnores(dir, l string) bool {
	probe := strings.TrimSuffix(l, "/") + "/efk-probe"
	return exec.Command("git", "-C", dir, "check-ignore", "-q", "--no-index", probe).Run() == nil
}
