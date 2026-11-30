package cli

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/routine"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// precheckStreakAlert is how many failed prechecks in a row put routine-precheck:<id> in `efk pending`.
const precheckStreakAlert = 3

// routineMaskPrefix is worker.MaskPrefix; tests swap it. A precheck runs under it when
// sandbox.mask_credentials is on, so a masked precheck cannot see the gh login or other credentials.
var routineMaskPrefix = worker.MaskPrefix

// routinePrecheckExec starts the precheck process; tests swap it. It is a reviewed process seam
// (maskSeams): runPrecheck hands it the MaskPrefix result as Spec.Prefix.
var routinePrecheckExec = execPrecheck

func execPrecheck(ctx context.Context, s worker.Spec) (worker.Result, error) {
	return worker.Run(ctx, s)
}

type precheckVerdict int

const (
	precheckFire      precheckVerdict = iota // exit 0 (or no precheck): fire the slot
	precheckSkip                             // exit 1: skip the slot quietly
	precheckFailed                           // anything else: skip the slot with PRECHECK_FAILED
	precheckCancelled                        // the daemon is stopping: emit nothing
)

// runPrecheck runs f's precheck for one fresh firing. It runs outside any store Mutate, in a
// throwaway detached worktree at HEAD (git factory) or a temp folder (folder factory), never in
// the main checkout, with gateEnv plus EFK_ROUTINE_ID, under the credential mask when
// sandbox.mask_credentials is on. detail says why a precheck failed.
func (d *daemon) runPrecheck(ctx context.Context, applied *config.Config, f routine.File) (v precheckVerdict, detail string) {
	if f.Precheck == "" {
		return precheckFire, ""
	}
	var prefix []string
	if applied.MaskCredentials() {
		var err error
		if prefix, err = routineMaskPrefix(maskOptsFor(ctx, applied.Folder(), ".")); err != nil {
			return precheckFailed, "credential masking is required and unavailable, so the precheck did not run: " + err.Error()
		}
	}
	folder := applied.Folder()
	snapshot, touched := porcelain, "the precheck changed the main checkout (git status --porcelain differs)"
	if folder {
		root, err := folderRoot(d.e.dir)
		if err != nil {
			return precheckFailed, err.Error()
		}
		snapshot = func() (string, error) { return folderFingerprint(root, d.e.dir) }
		touched = "the precheck changed the factory folder " + root
	}
	before, err := snapshot()
	if err != nil {
		return precheckFailed, "cannot read the main checkout state: " + err.Error()
	}
	parent, err := os.MkdirTemp("", "efk-precheck-")
	if err != nil {
		return precheckFailed, err.Error()
	}
	ws := filepath.Join(parent, "ws")
	if folder {
		defer func() { _ = os.RemoveAll(parent) }()
		if err := os.Mkdir(ws, 0o700); err != nil {
			return precheckFailed, err.Error()
		}
	} else {
		defer func() {
			_, _ = gitRun("git", "worktree", "remove", "--force", ws)
			_ = os.RemoveAll(parent)
			_, _ = gitRun("git", "worktree", "prune")
		}()
		if b, err := gitRun("git", "-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "--detach", ws, "HEAD"); err != nil {
			return precheckFailed, fmt.Sprintf("git worktree add %s: %v: %s", ws, err, strings.TrimSpace(string(b)))
		}
	}
	res, err := routinePrecheckExec(ctx, worker.Spec{Shell: f.Precheck, Prefix: prefix, Dir: ws, Timeout: routine.PrecheckLimit(f),
		Env: append(gateEnv(), "EFK_ROUTINE_ID="+f.ID)})
	if ctx.Err() != nil {
		return precheckCancelled, ""
	}
	if err != nil {
		return precheckFailed, "cannot start the precheck: " + err.Error()
	}
	if after, err := snapshot(); err != nil || after != before {
		return precheckFailed, touched
	}
	switch {
	case res.TimedOut:
		return precheckFailed, fmt.Sprintf("the precheck timed out after %s", routine.PrecheckLimit(f))
	case res.Stopped:
		return precheckFailed, "the precheck was stopped"
	case res.Code == 0:
		return precheckFire, ""
	case res.Code == 1:
		return precheckSkip, ""
	}
	return precheckFailed, fmt.Sprintf("the precheck exited %d (0 fires, 1 skips quietly)", res.Code)
}
