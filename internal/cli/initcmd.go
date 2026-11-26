package cli

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/compile"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/schedule"
)

// GitignoreLines are what `efk init` appends: runtime state stays out of git.
var GitignoreLines = []string{".factory/", ".worktrees/"}

// Init implements `efk init --mode code|folder [--dir D] [--test CMD] [--from-intent F]`: compile
// <dir>/efk.yaml from the intent written by `efk interview done` (default <dir>/intent.yaml; refused
// with INTENT_UNRECORDED unless <dir>/blobs holds those exact bytes) plus what it detects. Code mode
// (a git repo, NOT_A_GIT_REPO outside one) detects harnesses on PATH (planner, engineer, an
// independent reviewer), gates from Makefile/package.json/go.mod and the GitHub repo from origin,
// and adds the runtime dirs to .gitignore. Folder mode (plain files) runs no git at all: no origin,
// base branch, .gitignore, effects or sdlc block, and a placeholder test gate. Without --mode it
// asks on a terminal; MODE_REQUIRED otherwise. Only installed packs compile; others fail with
// PACK_NOT_AVAILABLE. Refuses when <dir>/efk.yaml already exists.
func Init(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		fs := flag.NewFlagSet("init", flag.ContinueOnError)
		fs.SetOutput(errw)
		dir := dirFlag(fs)
		test := fs.String("test", "", "test gate command (default: detected from Makefile | package.json | go.mod; folder mode: true)")
		from := fs.String("from-intent", "", "intent written by efk interview done (default <dir>/intent.yaml)")
		mode := fs.String("mode", "", "code (a git repo; changes ship as pull requests) or folder (plain files, no git; you approve each output); asked on a terminal when omitted")
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 || (*mode != "" && *mode != config.ModeCode && *mode != config.ModeFolder) {
			return efkerr.New("USAGE", "efk init --mode code|folder [--dir D] [--test CMD] [--from-intent FILE]  (run `efk interview` first)")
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
		m, err := initMode(*mode, errw)
		if err != nil {
			return err
		}
		folder := m == config.ModeFolder
		if !folder && gitOut("rev-parse", "--is-inside-work-tree") != "true" {
			return efkerr.New("NOT_A_GIT_REPO", "--mode code needs a git repo: run efk init inside a git checkout, or use --mode folder for plain files")
		}
		caller := callerHarness()
		in.Harnesses = preferCaller(in.Harnesses, caller)
		root, _ := filepath.Abs(".")
		env := compile.Env{Installed: installedPacks(reg), LookPath: exec.LookPath, Root: root, Name: filepath.Base(root),
			Test: *test, ListModels: listModels, Mode: m}
		if !folder {
			env.Origin, env.Base = gitOut("config", "--get", "remote.origin.url"), detectBase()
		}
		body, err := compile.Compile(in, env)
		if err != nil {
			return err
		}
		if err := kitGate(d, intent); err != nil {
			return err
		}
		files := compile.WorkflowPlans(in)
		routines, skipped := compile.WorkflowRoutines(in, schedule.LocalZone())
		for n, b := range routines {
			files[n] = b
		}
		paths, err := writeFactory(d, cfg, body, files)
		if err != nil {
			return err
		}
		var planPaths, routinePaths []string
		for _, p := range paths {
			if strings.HasSuffix(p, ".routine.yaml") {
				routinePaths = append(routinePaths, p)
			} else {
				planPaths = append(planPaths, p)
			}
		}
		picked := compile.DetectHarnesses(in.Harnesses, env.LookPath)
		res := map[string]any{"config": cfg, "mode": m, "harnesses": picked, "detected_harness": caller,
			"next": "review " + cfg + " with the human; setup ends here. Apply, plans and the daemon only when the human asks."}
		if folder {
			gate := *test
			if gate == "" {
				gate = "true"
			}
			froot, err := folderRoot(d) // outputs/ sits next to the factory folder
			if err != nil {
				return err
			}
			res["gates"], res["outputs"] = map[string]string{"test": gate}, filepath.Join(froot, folderOutputs)
		} else {
			added, err := appendGitignore(".gitignore", GitignoreLines)
			if err != nil {
				return err
			}
			res["repo"], res["base"], res["gitignore_added"], res["gates"] = compile.Repo(env.Origin), env.Base, added, compile.DetectGates(root)
			if in.Pack["sdlc"]["repo"] != "" {
				res["repo"] = in.Pack["sdlc"]["repo"]
			}
		}
		if len(planPaths) > 0 {
			res["workflow_plans"] = planPaths
			res["next"] = "review " + cfg + " with the human; setup ends here. When the human asks: efk apply; efk plan add " + planPaths[0] +
				"; later parts only after the human finished their step (see each file's context); efk daemon --once"
		}
		if len(routinePaths) > 0 {
			res["workflow_routines"] = routinePaths
			res["next"] = res["next"].(string) + "; to run it on its schedule: efk routine add " + routinePaths[0] + ", then the human approves it in efk pending"
		}
		if len(skipped) > 0 {
			res["routines_skipped"] = skipped
		}
		if caller != "" && !slices.Contains(picked, caller) {
			using := "no supported harness on PATH, see " + cfg
			if len(picked) > 0 {
				using = "using " + picked[0]
			}
			res["harness_note"] = caller + " detected but not on PATH; " + using
		}
		return writeJSON(out, res)
	}
}

// initStdin and initStdinTTY are where `efk init` asks the mode (test seams).
var (
	initStdin    io.Reader = os.Stdin
	initStdinTTY           = approve.StdinTTY
)

// modeQuestion is what `efk init` asks on a terminal when --mode is omitted.
const modeQuestion = "Mode? code (git repo, pull requests) / folder (plain files, you approve each output) "

// initMode is --mode when given, else the human's answer to modeQuestion on a terminal (asked
// again until it is code or folder). With no terminal, or no answer, it is MODE_REQUIRED: the
// mode is the human's choice, never a default.
func initMode(flagged string, errw io.Writer) (string, error) {
	if flagged != "" {
		return flagged, nil
	}
	need := "pass --mode code (a git repo; changes ship as pull requests) or --mode folder (plain files, no git; you approve each output); ask the human which"
	if !initStdinTTY() {
		return "", efkerr.New("MODE_REQUIRED", "stdin is not a terminal: "+need)
	}
	r := bufio.NewReader(initStdin)
	for {
		fmt.Fprint(errw, modeQuestion)
		line, err := r.ReadString('\n')
		if a := strings.ToLower(strings.TrimSpace(line)); a == config.ModeCode || a == config.ModeFolder {
			return a, nil
		}
		if err != nil {
			return "", efkerr.New("MODE_REQUIRED", "no answer: "+need)
		}
		fmt.Fprintln(errw, "Answer code or folder.")
	}
}

// writeFactory writes files (the workflow plan templates and routine drafts) into <d>/workflows,
// then efk.yaml last. It refuses (FACTORY_EXISTS) before touching anything when a destination
// exists; on any later error it removes every file this run created. It returns their paths, sorted.
func writeFactory(d, cfg string, body []byte, files map[string][]byte) ([]string, error) {
	wd := filepath.Join(d, "workflows")
	names := make([]string, 0, len(files))
	for n := range files {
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
			if err := os.WriteFile(tmp, files[n], 0o644); err != nil {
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
	b, err := gitOutput(context.Background(), "", append([]string{"-C", dir}, args...)...)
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
	return gitExec(context.Background(), "", nil, nil, "-C", dir, "check-ignore", "-q", "--no-index", probe) == nil
}
