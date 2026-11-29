// Package compile turns an intent (from `efk interview`) plus what it can detect about the repo
// and the machine into a draft factory config (.factory/efk.yaml). Pure and deterministic given
// its Env: it never writes files, never calls a model, and only targets installed packs.
// The draft is a *proposal*: safety keys take effect only after the human's `efk apply`.
package compile

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
)

// Env is everything the compiler may look at besides the intent.
type Env struct {
	Installed []string                     // packs with registered effect kinds (e.g. [sdlc])
	LookPath  func(string) (string, error) // exec.LookPath in production; fakes in tests
	Root      string                       // repo root: Makefile / package.json / go.mod are read here
	Name      string                       // factory name (default: base of Root)
	Origin    string                       // `git config remote.origin.url`
	Base      string                       // base branch (default main)
	Test      string                       // explicit test gate (efk init --test) overrides detection
	// Mode is config.ModeFolder for a folder factory (no git: no effects, no sdlc block, Origin and
	// Base unused, gates run in each task's run folder); "" or config.ModeCode renders a code factory.
	Mode string
	// ListModels returns the models a harness reports (nil when it can't list); nil func = defaults only.
	ListModels func(harness string) []string
}

// Harnesses EFK can detect on PATH, in default preference order, with the binary each runs.
var detectOrder = []struct{ id, bin string }{{"pi", "pi"}, {"hermes", "hermes"}, {"claude-code", "claude"}, {"codex", "codex"}}

// models are the defaults per harness, preferred first; a checker picks one of another family.
var models = map[string][]string{
	"claude-code": {"claude-sonnet-4-5"},
	"codex":       {"gpt-5"},
	"pi":          {"anthropic/claude-sonnet-4-5", "openai/gpt-5"},
	"hermes":      {"anthropic/claude-sonnet-4-5", "openai/gpt-5"},
	"antigravity": {"gemini-2.5-pro", "claude-sonnet-4-5"},
}

var ghRemote = regexp.MustCompile(`github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$`)

// Repo returns owner/name from a GitHub origin URL (https or ssh form), else "".
func Repo(origin string) string {
	if m := ghRemote.FindStringSubmatch(strings.TrimSpace(origin)); m != nil {
		return m[1]
	}
	return ""
}

// DetectHarnesses lists the harness ids found on PATH: the intent's preference order first,
// then the default order.
func DetectHarnesses(pref []string, lookPath func(string) (string, error)) []string {
	var found []string
	for _, d := range detectOrder {
		if _, err := lookPath(d.bin); err == nil {
			found = append(found, d.id)
		}
	}
	var out []string
	for _, p := range pref {
		if slices.Contains(found, p) && !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	for _, f := range found {
		if !slices.Contains(out, f) {
			out = append(out, f)
		}
	}
	return out
}

type role struct{ harness, model, note string }

// ParsePiModels reads `pi --list-models` (header, then "provider  model  ...") as provider/model.
func ParsePiModels(out string) []string {
	var ms []string
	for i, ln := range strings.Split(out, "\n") {
		f := strings.Fields(ln)
		if i == 0 || len(f) < 2 {
			continue
		}
		ms = append(ms, f[0]+"/"+f[1])
	}
	return ms
}

// rank orders listed models for agent work: strong general models first, small ones last.
func rank(m string) int {
	l := strings.ToLower(m)
	for _, small := range []string{"haiku", "mini", "flash", "nano", "lite"} {
		if strings.Contains(l, small) {
			return 9
		}
	}
	for i, k := range []string{"sonnet", "opus", "gpt", "gemini"} {
		if strings.Contains(l, k) {
			return i
		}
	}
	return 8
}

// candidates returns the harness's models to try, best first: listed ones when it can list, else defaults.
func candidates(h string, list func(string) []string) []string {
	if list != nil {
		if ms := list(h); len(ms) > 0 {
			ms = slices.Clone(ms)
			// Same rank: newest first (higher version sorts later as text).
			slices.SortStableFunc(ms, func(a, b string) int {
				if d := rank(a) - rank(b); d != 0 {
					return d
				}
				return strings.Compare(b, a)
			})
			return ms
		}
	}
	return models[h]
}

// pickRoles chooses the producer (planner + engineer) and an independent reviewer.
func pickRoles(found []string, list func(string) []string) (prod, rev role) {
	models := func(h string) []string { return candidates(h, list) }
	if len(found) == 0 {
		prod = role{"claude-code", models("claude-code")[0], "no supported harness (pi, hermes, claude, codex) found on PATH; install one or change this"}
	} else {
		prod = role{found[0], models(found[0])[0], ""}
	}
	fam := config.ModelFamily(prod.model)
	// Prefer a different harness for the checker, then another model on the same harness.
	cands := slices.DeleteFunc(slices.Clone(found), func(h string) bool { return h == prod.harness })
	cands = append(cands, prod.harness)
	// Harnesses that listed their models are verified choices; try them before unverified defaults.
	listed := func(h string) bool { return list != nil && len(list(h)) > 0 }
	slices.SortStableFunc(cands, func(a, b string) int {
		switch {
		case listed(a) && !listed(b):
			return -1
		case listed(b) && !listed(a):
			return 1
		}
		return 0
	})
	for _, h := range cands {
		for _, m := range models(h) {
			if f := config.ModelFamily(m); f != "" && f != fam {
				return prod, role{h, m, ""}
			}
		}
	}
	if fam == "openai" {
		return prod, role{"claude-code", "claude-sonnet-4-5", "the reviewer must use another model family than the engineer; claude was not found on PATH"}
	}
	return prod, role{"codex", "gpt-5", "the reviewer must use another model family than the engineer; codex was not found on PATH"}
}

var makeTarget = regexp.MustCompile(`(?m)^([A-Za-z0-9_.-]+)\s*:`)

// DetectGates returns gate name → command from the repo: Makefile targets lint/test/build/e2e,
// else package.json scripts, else go.mod / Cargo.toml tests.
func DetectGates(root string) map[string]string {
	g := map[string]string{}
	want := []string{"lint", "test", "build", "e2e"}
	if b, err := os.ReadFile(filepath.Join(root, "Makefile")); err == nil {
		for _, m := range makeTarget.FindAllStringSubmatch(string(b), -1) {
			if slices.Contains(want, m[1]) {
				g[m[1]] = "make " + m[1]
			}
		}
	}
	if b, err := os.ReadFile(filepath.Join(root, "package.json")); err == nil {
		for _, s := range want {
			if _, ok := g[s]; !ok && regexp.MustCompile(`"scripts"\s*:\s*\{[^}]*"`+s+`"\s*:`).Match(b) {
				g[s] = "npm run " + s
				if s == "test" {
					g[s] = "npm test"
				}
			}
		}
	}
	if _, ok := g["test"]; !ok {
		for _, c := range []struct{ file, cmd string }{{"go.mod", "go test ./..."}, {"Cargo.toml", "cargo test"}} {
			if _, err := os.Stat(filepath.Join(root, c.file)); err == nil {
				g["test"] = c.cmd
				break
			}
		}
	}
	return g
}

// Compile renders the draft config for in. The mode picks the pack: code mode enables sdlc (the
// pull-request and merge effects), folder mode needs none. Every pack that results (the ones an
// older intent names, plus sdlc in code mode) must be installed; otherwise PACK_NOT_AVAILABLE names
// the pack and the milestone that ships it.
func Compile(in interview.Intent, env Env) ([]byte, error) {
	folder := env.Mode == config.ModeFolder
	// Packs come from the mode, not the interview: code mode is the sdlc pack (PR and merge
	// effects); folder mode needs none. An older intent's packs are kept and must be installed.
	packs := slices.Clone(in.Packs)
	if !folder && !slices.Contains(packs, "sdlc") {
		packs = append(packs, "sdlc")
	}
	for _, p := range packs {
		if !slices.Contains(env.Installed, p) {
			ms := interview.Milestone(p)
			if ms == "" {
				ms = "an unscheduled milestone"
			}
			return nil, efkerr.New("PACK_NOT_AVAILABLE", fmt.Sprintf("the %s pack is not built yet (planned for %s); installed: %s", p, ms, strings.Join(env.Installed, ", ")))
		}
	}
	if env.LookPath == nil {
		env.LookPath = func(string) (string, error) { return "", os.ErrNotExist }
	}
	if env.Base == "" {
		env.Base = "main"
	}
	if env.Name == "" {
		env.Name = filepath.Base(env.Root)
	}
	sd := in.Pack["sdlc"]
	repo := sd["repo"]
	if repo == "" {
		repo = Repo(env.Origin)
	}
	tier := sd["merge_tier"]
	if tier == "" {
		tier = "REVIEWED"
	}
	// A folder factory's gates run in each task's run folder, so the root's build files say nothing.
	gates := map[string]string{}
	if !folder {
		gates = DetectGates(env.Root)
	}
	if env.Test != "" {
		gates["test"] = env.Test
	}
	prod, rev := pickRoles(DetectHarnesses(in.Harnesses, env.LookPath), env.ListModels)

	var b strings.Builder
	w := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	w("# EFK factory config, compiled from your intent. Safety keys only take effect after `efk apply`.")
	w("# Reference: docs/reference-config.md")
	for _, gl := range in.Goals {
		w("# goal: %s", oneLine(gl))
	}
	for _, n := range in.NeverWithoutMe {
		w("# never without you: %s", oneLine(n))
	}
	for _, m := range in.SuccessMetrics {
		w("# success metric: %s", oneLine(m))
	}
	for _, wf := range in.Workflows {
		w("# workflow: %s (%s)", oneLine(wf.Name), oneLine(wf.Trigger))
		if wf.ShipsTo != "" {
			w("#   ships to: %s", oneLine(wf.ShipsTo))
		}
		if len(wf.Examples) > 0 {
			w("#   example: %s", oneLine(wf.Examples[0]))
		}
		for _, c := range wf.Clarifications {
			w("#   clarified: %s", oneLine(c))
		}
		if !hasEFKStep(wf) {
			w("# workflow: %s: every step is yours; nothing for EFK to run", oneLine(wf.Name))
		}
	}
	w("name: %s", quote(env.Name))
	if folder {
		w("# folder: plain files and no git; each task writes into its own run folder outputs/<workflow>/<UTC time>-<task>/,")
		w("# and its verified output waits for your approval there (nothing is pushed, merged or copied).")
		w("mode: %s", config.ModeFolder)
	}
	if len(packs) > 0 {
		w("packs: [%s]", strings.Join(packs, ", "))
	}
	w("roles:")
	writeRole := func(id, stage, checks, comment string, r role) {
		w("  # %s", comment)
		if r.note != "" {
			w("  # NOTE: %s", r.note)
		}
		w("  %s:", id)
		w("    stage: %s", stage)
		if checks != "" {
			w("    checks: %s", checks)
		}
		w("    harness: %s", r.harness)
		w("    model: %s", r.model)
		w("    env_allow: [PATH, HOME]")
	}
	writeRole("planner", "PLAN", "", "PLAN: turns a goal or `efk ask` request into a plan file (plans still need approval).", prod)
	writeRole("plan_reviewer", "PLAN_REVIEW", "", "PLAN_REVIEW: reviews each plan added with `efk plan add` (PASS queues it; BLOCK waits for a human). Remove this role to opt out.", rev)
	produce := "PRODUCE: one harness run per task; commits on a branch, never pushes."
	if folder {
		produce = "PRODUCE: one harness run per task; writes its output into the task's run folder under outputs/."
	}
	writeRole("engineer", "PRODUCE", "", produce, prod)
	writeRole("reviewer", "VERIFY", "engineer", "VERIFY: checks the engineer's work with a model of another family.", rev)
	for _, wf := range in.Workflows {
		last := ""
		for i, st := range wf.Steps {
			if !isEFKStep(st) {
				continue
			}
			id := fmt.Sprintf("wf-%s-s%d", wf.ID, i+1)
			c := fmt.Sprintf("%s step %d: %s", oneLine(wf.Name), i+1, oneLine(st.Do))
			if len(st.Inputs) > 0 {
				c += "\n  # starts from: " + oneLine(strings.Join(st.Inputs, ", "))
			}
			if len(st.Outputs) > 0 {
				c += "\n  # produces: " + oneLine(strings.Join(st.Outputs, ", "))
			}
			writeRole(id, "PRODUCE", "", c, prod)
			last = id
		}
		if last == "" {
			continue
		}
		chk := rev
		if wf.CheckedBy == "" {
			chk.note = joinNote(chk.note, fmt.Sprintf("you said nobody checks %q; EFK adds an AI checker of another model family anyway. Remove it to opt out.", oneLine(wf.Name)))
		}
		c := fmt.Sprintf("independent AI check of %q (done when: %s); used by shadow evals, does not block release", oneLine(wf.Name), oneLine(wf.DoneWhen))
		if wf.CheckedBy != "" {
			c += "\n  # you said it is checked by: " + oneLine(wf.CheckedBy)
		}
		writeRole("wf-"+wf.ID+"-check", "VERIFY", last, c, chk)
	}
	if folder {
		w("gates:")
		w("  # EFK runs these (never the worker) in each task's run folder, before you approve its output.")
		w("  commands:")
		if len(gates) == 0 {
			w("    test: \"true\"  # replace with a check on your output, e.g. test -s shortlist.csv")
		}
		for _, k := range sortedKeys(gates) {
			w("    %s: %s", k, quote(gates[k]))
		}
		return []byte(b.String()), nil
	}
	w("effects:")
	w("  # Push + PR + merge are EFK effects run with your own `gh auth login` (no tokens).")
	w("  gh.pr_create: {enabled: true}")
	w("  git.merge_pr: {enabled: true, tier: %s}", tier)
	w("gates:")
	w("  # EFK runs these (never the worker) on the worker's committed branch before release.")
	w("  commands:")
	if len(gates) == 0 {
		w("    test: \"true\"  # no Makefile/package.json/go.mod found: replace with your test command")
	}
	for _, k := range sortedKeys(gates) {
		w("    %s: %s", k, quote(gates[k]))
	}
	w("sdlc:")
	if repo == "" {
		w("  repos: []  # add owner/repo (no github.com origin found)")
	} else {
		w("  repos: [%s]", repo)
	}
	w("  base_branches: [%s]", env.Base)
	if sug := kit.Suggest(packs, []string{"PLAN", "PLAN_REVIEW", "PRODUCE", "VERIFY", "RELEASE"}, nil); len(sug) > 0 {
		w("# Suggested tools (after `efk apply`): %s", suggestIDs(sug))
	}
	return []byte(b.String()), nil
}

// isEFKStep: only an explicit human_decides=false is EFK's; nil (unknown owner) fails safe to "me".
func isEFKStep(st interview.Step) bool { return st.HumanDecides != nil && !*st.HumanDecides }

func hasEFKStep(wf interview.Workflow) bool { return slices.ContainsFunc(wf.Steps, isEFKStep) }

func joinNote(a, b string) string {
	if a == "" {
		return b
	}
	return a + "; " + b
}

func suggestIDs(s []kit.Suggestion) string {
	var ids []string
	for i, x := range s {
		if i == 3 {
			break
		}
		ids = append(ids, "efk kit add "+x.ID)
	}
	return strings.Join(ids, "; ")
}

func sortedKeys(m map[string]string) []string {
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

func oneLine(s string) string { return strings.Join(strings.Fields(s), " ") }

func quote(s string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

// Defaults is a minimal intent used by compile tests. It names no packs, as no new interview does.
func Defaults() interview.Intent {
	return interview.Intent{Goals: []string{"ship changes to this repo through reviewed, gated pull requests"}}
}
