package cli

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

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
	if _, err := os.Stat(dir); err != nil {
		return nil, efkerr.New("NOT_INITIALIZED", "no factory dir "+dir)
	}
	var as []teardownAction
	if sp, err := serviceFor(dir); err == nil {
		if _, err := os.Stat(sp.File); err == nil {
			as = append(as, teardownAction{Op: "stop_service", Path: sp.File})
		}
	}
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
		if n := unpushed(b, base); n > 0 {
			a.Note = fmt.Sprintf("unpushed: %d commits not on %s or any remote", n, base)
		}
		as = append(as, a)
	}
	if mode == "uninstall" {
		if _, err := os.Stat(".worktrees"); err == nil {
			as = append(as, teardownAction{Op: "remove_path", Path: ".worktrees"})
		}
		as = append(as, teardownAction{Op: "remove_path", Path: dir})
		if b, err := os.ReadFile(".gitignore"); err == nil {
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

// efkWorktrees lists registered git worktrees under ./.worktrees (relative paths, git's order).
func efkWorktrees() []string {
	out, err := exec.Command("git", "worktree", "list", "--porcelain").Output()
	if err != nil {
		return nil
	}
	root, _ := filepath.Abs(".") // Abs first: EvalSymlinks(".") returns "." unresolved
	if rp, err := filepath.EvalSymlinks(root); err == nil {
		root = rp
	}
	pre := filepath.Join(root, ".worktrees") + string(filepath.Separator)
	var ws []string
	for _, l := range strings.Split(string(out), "\n") {
		p, ok := strings.CutPrefix(l, "worktree ")
		if !ok {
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
	b, err := exec.Command("git", "-C", w, "status", "--porcelain").Output()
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
	b, err := exec.Command("git", "for-each-ref", "--format=%(refname:short)", "refs/heads/efk/").Output()
	if err != nil {
		return nil
	}
	return strings.Fields(string(b))
}

// unpushed counts commits on b that are on neither base nor any remote-tracking ref (0 on error).
func unpushed(b, base string) int {
	out, err := exec.Command("git", "rev-list", "--count", b, "--not", base, "--remotes").Output()
	if err != nil {
		return 0
	}
	n, _ := strconv.Atoi(strings.TrimSpace(string(out)))
	return n
}

// execTeardown runs the actions in order. Work that exists nowhere else (a dirty worktree or an
// unpushed branch) refuses the whole run before any change unless force. Each step tolerates
// "already gone" so a half-finished run can be rerun.
func execTeardown(dir string, as []teardownAction, force bool) error {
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
			if sp, err = serviceFor(dir); err == nil {
				err = stopService(sp)
			}
		case "remove_worktree":
			if b, e := exec.Command("git", "worktree", "remove", "--force", a.Path).CombinedOutput(); e != nil {
				if _, serr := os.Stat(a.Path); serr == nil {
					err = fmt.Errorf("git worktree remove %s: %v: %s", a.Path, e, bytes.TrimSpace(b))
				}
			}
		case "delete_branch":
			if b, e := exec.Command("git", "branch", "-D", a.Path).CombinedOutput(); e != nil {
				if exec.Command("git", "rev-parse", "--verify", "-q", "refs/heads/"+a.Path).Run() == nil {
					err = fmt.Errorf("git branch -D %s: %v: %s", a.Path, e, bytes.TrimSpace(b))
				}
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
	_ = exec.Command("git", "worktree", "prune").Run()
	return nil
}
