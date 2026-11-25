package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
)

// teardownLockWait is how long teardown waits for a stopped daemon to release its lock.
var teardownLockWait = 5 * time.Second

// gitignoreHeader is the comment appendGitignore writes before GitignoreLines.
const gitignoreHeader = "# efk runtime state"

// stripGitignore removes the block appendGitignore wrote: the header line plus the
// GitignoreLines entries directly after it. Identical lines elsewhere are the user's and stay.
func stripGitignore(s string) (string, bool) {
	ours := map[string]bool{}
	for _, l := range GitignoreLines {
		ours[l] = true
	}
	lines := strings.Split(s, "\n")
	var keep []string
	changed := false
	for i := 0; i < len(lines); i++ {
		if strings.TrimSpace(lines[i]) != gitignoreHeader {
			keep = append(keep, lines[i])
			continue
		}
		changed = true
		for i+1 < len(lines) && ours[strings.TrimSpace(lines[i+1])] {
			i++
		}
	}
	return strings.Join(keep, "\n"), changed
}

// teardownAction is one step of reset/uninstall; Note explains risk (e.g. dirty worktree).
type teardownAction struct {
	Op   string `json:"op"`
	Path string `json:"path"`
	Note string `json:"note,omitempty"`
}

// planTeardown lists what reset/uninstall would do, in execution order. Read-only.
func planTeardown(dir, mode string, keepLog bool) ([]teardownAction, error) {
	// Only a real factory dir (holds efk.yaml) and never the repo root: a typo'd --dir must not
	// turn reset/uninstall into "delete this folder".
	if _, err := os.Stat(filepath.Join(dir, "efk.yaml")); err != nil {
		return nil, efkerr.New("NOT_INITIALIZED", "no factory in "+dir+" (no efk.yaml)")
	}
	if samePath(dir, ".") {
		return nil, efkerr.New("NOT_INITIALIZED", "--dir "+dir+" is the repo root, not a factory dir")
	}
	var as []teardownAction
	if sp, err := serviceFor(dir, repoRoot(dir)); err == nil {
		if f := sp.installedFile(); f != "" {
			as = append(as, teardownAction{Op: "stop_service", Path: f})
		}
	}
	// A folder factory made no worktree, branch or .gitignore line, and a git repo around it is
	// not its own: no git step at all. Its outputs/ is the human's work and stays.
	folder := teardownFolder(dir)
	if !folder {
		for _, w := range efkWorktrees() {
			a := teardownAction{Op: "remove_worktree", Path: w}
			if n := dirtyCount(w); n > 0 {
				a.Note = fmt.Sprintf("dirty: %d uncommitted files", n)
			}
			as = append(as, a)
		}
		base := detectBase()
		for _, b := range efkBranches() {
			a := teardownAction{Op: "delete_branch", Path: b}
			if n := unpushed(b, base); n < 0 {
				a.Note = "unpushed: unknown (could not compare with " + base + " or remotes)"
			} else if n > 0 {
				a.Note = fmt.Sprintf("unpushed: %d commits not on %s or any remote", n, base)
			}
			as = append(as, a)
		}
	}
	if mode == "uninstall" {
		if _, err := os.Stat(".worktrees"); err == nil && !folder {
			// rmdir only: succeeds when EFK's worktrees were all that lived there.
			as = append(as, teardownAction{Op: "remove_empty_dir", Path: ".worktrees"})
		}
		as = append(as, teardownAction{Op: "remove_path", Path: dir})
		if b, err := os.ReadFile(".gitignore"); err == nil && !folder {
			if _, changed := stripGitignore(string(b)); changed {
				as = append(as, teardownAction{Op: "strip_gitignore", Path: ".gitignore"})
			}
		}
		return as, nil
	}
	ents, err := os.ReadDir(dir) // sorted by name
	if err != nil {
		return nil, err
	}
	// locks/ stays: the daemon lock we hold while executing lives there.
	keep := map[string]bool{"efk.yaml": true, "intent.yaml": true, "locks": true}
	if keepLog {
		keep["events.jsonl"], keep["blobs"] = true, true
	}
	for _, e := range ents {
		if !keep[e.Name()] {
			as = append(as, teardownAction{Op: "remove_path", Path: filepath.Join(dir, e.Name())})
		}
	}
	return as, nil
}

// efkWorktrees lists registered git worktrees under ./.worktrees on an efk/* branch (relative
// paths, git's order). Worktrees on any other branch are the user's and are never touched.
func efkWorktrees() []string {
	out, err := gitOutput(context.Background(), "", "worktree", "list", "--porcelain")
	if err != nil {
		return nil
	}
	root, _ := filepath.Abs(".") // Abs first: EvalSymlinks(".") returns "." unresolved
	if rp, err := filepath.EvalSymlinks(root); err == nil {
		root = rp
	}
	pre := filepath.Join(root, ".worktrees") + string(filepath.Separator)
	var ws []string
	for _, rec := range strings.Split(string(out), "\n\n") { // one blank-line-separated record per worktree
		var p string
		efk := false
		for _, l := range strings.Split(rec, "\n") {
			if v, ok := strings.CutPrefix(l, "worktree "); ok {
				p = v
			} else if v, ok := strings.CutPrefix(l, "branch "); ok {
				efk = strings.HasPrefix(v, "refs/heads/efk/")
			}
		}
		if p == "" || !efk {
			continue
		}
		if rp, err := filepath.EvalSymlinks(p); err == nil {
			p = rp
		}
		if strings.HasPrefix(p, pre) {
			ws = append(ws, filepath.Join(".worktrees", strings.TrimPrefix(p, pre)))
		}
	}
	return ws
}

// dirtyCount is the number of uncommitted entries in worktree w (0 if git fails).
func dirtyCount(w string) int {
	b, err := gitOutput(context.Background(), "", "-C", w, "status", "--porcelain")
	if err != nil {
		return 0
	}
	t := strings.TrimSpace(string(b))
	if t == "" {
		return 0
	}
	return len(strings.Split(t, "\n"))
}

// efkBranches lists local branches named efk/*, sorted.
func efkBranches() []string {
	b, err := gitOutput(context.Background(), "", "for-each-ref", "--format=%(refname:short)", "refs/heads/efk/")
	if err != nil {
		return nil
	}
	return strings.Fields(string(b))
}

// unpushed counts commits on b that are on neither base nor any remote-tracking ref. It fails
// closed: -1 when that can't be determined (base missing, git error), so the branch needs --force.
func unpushed(b, base string) int {
	if gitExec(context.Background(), "", nil, nil, "rev-parse", "--verify", "-q", base+"^{commit}") != nil {
		return -1
	}
	out, err := gitOutput(context.Background(), "", "rev-list", "--count", b, "--not", base, "--remotes")
	if err != nil {
		return -1
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		return -1
	}
	return n
}

// execTeardown runs the actions in order. Work that exists nowhere else (a dirty worktree or an
// unpushed branch) refuses the whole run before any change unless force. Each step tolerates
// "already gone" so a half-finished run can be rerun.
func execTeardown(dir string, as []teardownAction, force bool) error {
	folder := teardownFolder(dir) // before the steps: uninstall removes dir
	if !force {
		for _, a := range as {
			if (a.Op == "remove_worktree" || a.Op == "delete_branch") && a.Note != "" {
				return efkerr.New("TEARDOWN_DIRTY", a.Path+" holds work that exists nowhere else ("+a.Note+")")
			}
		}
	}
	for _, a := range as {
		var err error
		switch a.Op {
		case "stop_service":
			var sp serviceSpec
			if sp, err = serviceFor(dir, repoRoot(dir)); err == nil {
				err = stopService(sp)
			}
		case "remove_worktree":
			if b, e := gitCombined(context.Background(), "", "worktree", "remove", "--force", a.Path); e != nil {
				if _, serr := os.Stat(a.Path); serr == nil {
					err = fmt.Errorf("git worktree remove %s: %v: %s", a.Path, e, bytes.TrimSpace(b))
				}
			}
		case "delete_branch":
			if b, e := gitCombined(context.Background(), "", "branch", "-D", a.Path); e != nil {
				if gitExec(context.Background(), "", nil, nil, "rev-parse", "--verify", "-q", "refs/heads/"+a.Path) == nil {
					err = fmt.Errorf("git branch -D %s: %v: %s", a.Path, e, bytes.TrimSpace(b))
				}
			}
		case "remove_empty_dir":
			if e := os.Remove(a.Path); e != nil && !os.IsNotExist(e) {
				a.Note = "kept: not empty (holds files EFK did not create)"
			}
		case "remove_path":
			err = os.RemoveAll(a.Path)
		case "strip_gitignore":
			var b []byte
			if b, err = os.ReadFile(a.Path); err == nil {
				s, _ := stripGitignore(string(b))
				err = os.WriteFile(a.Path, []byte(s), 0o644)
			}
		}
		if err != nil && !os.IsNotExist(err) {
			return efkerr.New("TEARDOWN_FAILED", a.Op+" "+a.Path+": "+err.Error())
		}
	}
	if !folder {
		_ = gitExec(context.Background(), "", nil, nil, "worktree", "prune")
	}
	return nil
}

// teardownFolder reports whether factory dir is a folder factory, so that teardown runs no git
// step. The applied config decides; without one (never applied, or a log that does not replay)
// efk.yaml's mode does, as efk init wrote it: a damaged log must not make the uninstall of a
// folder factory run git in a repo it only sits in. When efk.yaml cannot tell either (missing,
// unreadable or not YAML) it answers false, today's code path: that path refuses a subfolder of
// a repo (TEARDOWN_NOT_ROOT) and lists every git step in the dry run the human confirms.
func teardownFolder(dir string) bool {
	// A plain replay, not the store: a teardown preview writes nothing (not even a snapshot).
	if rp := replayLog(filepath.Join(dir, "events.jsonl"), 0); rp.err == nil {
		if applied, err := config.AppliedAt(rp.tail.ConfigSHA256, (&cfgEnv{dir: dir}).blobs()); err == nil && applied != nil {
			return applied.Folder()
		}
	}
	b, err := os.ReadFile(filepath.Join(dir, "efk.yaml"))
	if err != nil {
		return false
	}
	var m struct {
		Mode string `yaml:"mode"`
	}
	return yaml.Unmarshal(b, &m) == nil && m.Mode == config.ModeFolder
}

// Teardown implements `efk reset` (wipe state, keep efk.yaml + intent.yaml) and `efk uninstall`
// (remove everything EFK added to this project). Without --confirm it is a dry run that prints
// the actions and the token that binds them; with it, a human yes is required (TTY or --quote).
func Teardown(mode string) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		fs := flag.NewFlagSet(mode, flag.ContinueOnError)
		fs.SetOutput(errw)
		dir := dirFlag(fs)
		confirm := fs.String("confirm", "", "token from the dry run")
		quote := fs.String("quote", "", "the human's exact words, when not at a terminal")
		force := fs.Bool("force", false, "discard uncommitted work and unpushed efk/* branches")
		keepLog := false
		if mode == "reset" {
			fs.BoolVar(&keepLog, "keep-log", false, "keep events.jsonl and blobs/ (the log and applied settings)")
		}
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk "+mode+" [--confirm T [--quote Q]] [--force] [--dir D]")
		}
		if isWorker() {
			return efkerr.New("WORKER_FORBIDDEN", "workers cannot "+mode+" the factory")
		}
		folder := teardownFolder(*dir)
		if folder {
			// A folder factory's root is the folder holding its factory dir, git repo or not.
			if !samePath(repoRoot(*dir), ".") {
				return efkerr.New("TEARDOWN_NOT_ROOT", "run efk "+mode+" from the factory folder "+repoRoot(*dir))
			}
		} else if top := gitOut("rev-parse", "--show-toplevel"); top != "" && !samePath(top, ".") {
			return efkerr.New("TEARDOWN_NOT_ROOT", "run efk "+mode+" from the repository root "+top)
		}
		as, err := planTeardown(*dir, mode, keepLog)
		if err != nil {
			return err
		}
		res := map[string]any{"mode": mode, "actions": as}
		if _, err := os.Stat(folderOutputs); err == nil && folder {
			res["kept"] = []string{folderOutputs + "/ (your outputs: EFK never deletes them)"}
		}
		if mode == "reset" && !keepLog {
			res["next_after"] = "efk apply  (reset removed the applied settings)"
		}
		content, _ := json.Marshal(map[string]any{"mode": mode, "force": *force, "actions": as})
		if *confirm == "" {
			tok := approve.Token(content)
			res["dry_run"], res["token"], res["next"] = true, tok, "efk "+mode+" --confirm "+tok
			if len(as) == 0 || as[0].Op != "stop_service" {
				res["warning"] = "no daemon service found for this factory; services are named after the folder and its path, so if you renamed the folder or moved the repo, run efk daemon status from the old path or remove the service file by hand"
			}
			return writeJSON(out, res)
		}
		ctx := context.Background()
		if _, err := approver.Approve(ctx, approve.Request{ID: mode, What: "efk " + mode, Content: content},
			approve.Input{Confirm: *confirm, Quote: *quote}); err != nil {
			var e *efkerr.Error
			if errors.As(err, &e) && e.Code == "APPROVAL_STALE" {
				return efkerr.New("TEARDOWN_STALE", "the project changed since the preview, or the code is wrong")
			}
			return err
		}
		// The service restarts the daemon, so stop it before waiting for the lock.
		if sp, err := serviceFor(*dir, repoRoot(*dir)); err == nil {
			if f := sp.installedFile(); f != "" {
				if err := stopService(sp); err != nil {
					return efkerr.New("TEARDOWN_FAILED", "stop_service "+f+": "+err.Error())
				}
			}
		}
		if err := os.MkdirAll(filepath.Join(*dir, "locks"), 0o755); err != nil {
			return err
		}
		lctx, cancel := context.WithTimeout(ctx, teardownLockWait)
		l, err := lock.Acquire(lctx, filepath.Join(*dir, "locks", "daemon.lock"))
		cancel()
		if err != nil {
			return efkerr.New("DAEMON_RUNNING", "a daemon not started by the service holds the lock (you ran `efk daemon` in a terminal?); stop it and rerun")
		}
		err = execTeardown(*dir, as, *force)
		_ = l.Release()
		if err != nil {
			return err
		}
		res["done"] = true
		if mode == "uninstall" {
			res["hint"] = "EFK binary left in place; delete ~/.local/bin/efk to remove it entirely."
		}
		return writeJSON(out, res)
	}
}

// samePath reports whether a and b name the same directory after resolving symlinks.
func samePath(a, b string) bool {
	aa, _ := filepath.Abs(a) // Abs first: EvalSymlinks(".") returns "." unresolved
	ab, _ := filepath.Abs(b)
	ra, err1 := filepath.EvalSymlinks(aa)
	rb, err2 := filepath.EvalSymlinks(ab)
	if err1 != nil || err2 != nil {
		return true // can't tell: don't block
	}
	return ra == rb
}
