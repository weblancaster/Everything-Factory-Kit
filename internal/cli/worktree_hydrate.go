package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/gate"
	"github.com/weblancaster/Everything-Factory-Kit/internal/hydrate"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// worktreeSetupTimeout bounds one worktree.setup run.
const worktreeSetupTimeout = 30 * time.Minute

// hydrationMarker is the private file in a new worktree's own git dir that says its hydration has
// not finished. It lives outside the working tree, so it is never committed or copied.
const hydrationMarker = "efk-hydration-pending"

// worktreeGitDir is the git dir of the linked worktree at ws, read from its .git file ("" when it
// has none: not a linked worktree).
func worktreeGitDir(ws string) string {
	b, err := os.ReadFile(filepath.Join(ws, ".git"))
	if err != nil {
		return ""
	}
	dir, ok := strings.CutPrefix(strings.TrimSpace(string(b)), "gitdir:")
	if !ok {
		return ""
	}
	dir = strings.TrimSpace(dir)
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(ws, dir)
	}
	return dir
}

// checkHydrationLeftover fails closed on an existing worktree whose hydration never finished: it
// is not reused. The task is parked blocked_human naming the path.
func (d *daemon) checkHydrationLeftover(t *board.Task, ws string) error {
	gd := worktreeGitDir(ws)
	if gd == "" {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(gd, hydrationMarker)); err != nil {
		return nil
	}
	return blockQueued(d.e, t.TaskID, hydrate.CodeFailed, fmt.Sprintf("worktree %s carries an unfinished hydration marker (%s): an earlier hydration or worktree.setup failed and git would not remove it without --force. Inspect it, remove it yourself (`git worktree remove <path>`, or --force once you have checked it holds nothing you want), then `efk unblock %s`", ws, filepath.Join(gd, hydrationMarker), t.TaskID))
}

// hydrateNew copies worktree.copy_ignored into the new worktree ws and runs worktree.setup, before
// the task is claimed. On failure the task is parked blocked_human and the worktree removal is
// tried without --force; a worktree git refuses to remove stays, marker included, and is named in
// the message. The marker goes only after both steps succeed.
func (d *daemon) hydrateNew(t *board.Task, root, ws string, applied *config.Config, prefix []string) error {
	w := applied.Worktree
	if len(w.CopyIgnored) == 0 && w.Setup == "" {
		return nil
	}
	gb, err := gitRun("git", "-C", ws, "rev-parse", "--absolute-git-dir")
	gd := strings.TrimSpace(string(gb))
	if err != nil || gd == "" {
		return d.hydrationFailed(t, root, ws, fmt.Errorf("git rev-parse --absolute-git-dir: %v", err))
	}
	marker := filepath.Join(gd, hydrationMarker)
	if err := os.WriteFile(marker, []byte("worktree hydration started for "+t.TaskID+"\n"), 0o600); err != nil {
		return d.hydrationFailed(t, root, ws, fmt.Errorf("write %s: %v", marker, err))
	}
	if len(w.CopyIgnored) > 0 {
		_, err := hydrate.Hydrate(hydrate.Options{
			Src: root, Dst: ws, Entries: w.CopyIgnored, AllowSecret: w.AllowSecretCopies,
			IsIgnored: func(rel string) (bool, error) {
				_, err := gitRun("git", "-C", root, "check-ignore", "-q", "--", rel)
				if err == nil {
					return true, nil
				}
				var ee interface{ ExitCode() int }
				if errors.As(err, &ee) && ee.ExitCode() == 1 {
					return false, nil
				}
				return false, err
			},
		})
		if err != nil {
			return d.hydrationFailed(t, root, ws, err)
		}
	}
	if w.Setup != "" {
		if err := d.runWorktreeSetup(t, ws, w.Setup, prefix); err != nil {
			return d.hydrationFailed(t, root, ws, err)
		}
	}
	if err := os.Remove(marker); err != nil {
		return d.hydrationFailed(t, root, ws, fmt.Errorf("remove %s: %v", marker, err))
	}
	return nil
}

// hydrationFailed parks the task (queued → blocked_human), then tries `git worktree remove` WITHOUT
// --force. worktree remove ignores gitignored files, so a failed copy removes cleanly; one that git
// refuses (setup left tracked changes or untracked files) stays, marker included.
func (d *daemon) hydrationFailed(t *board.Task, root, ws string, cause error) error {
	code := hydrate.CodeFailed
	var ee *efkerr.Error
	if errors.As(cause, &ee) && ee.Code == hydrate.CodeSecrets {
		code = hydrate.CodeSecrets
	}
	msg := fmt.Sprintf("worktree hydration for %s failed: %v. Its worktree %s is removed when git finds it clean (never with --force); if that path still exists, inspect or remove it yourself. Fix worktree.copy_ignored / worktree.setup, `efk apply`, then `efk unblock %s`", t.TaskID, cause, ws, t.TaskID)
	if ee != nil && ee.Code == code {
		msg = fmt.Sprintf("worktree hydration for %s failed: %s. Its worktree %s is removed when git finds it clean (never with --force); if that path still exists, inspect or remove it yourself. Fix worktree.copy_ignored / worktree.allow_secret_copies / worktree.setup, `efk apply`, then `efk unblock %s`", t.TaskID, ee.Message, ws, t.TaskID)
	}
	perr := blockQueued(d.e, t.TaskID, code, msg)
	if b, err := gitRun("git", "-C", root, "worktree", "remove", ws); err != nil {
		d.log("worktree_hydration_left", t.TaskID, nil, map[string]any{"path": ws, "detail": string(bytes.TrimSpace(b))})
	} else {
		_, _ = gitRun("git", "-C", root, "worktree", "prune")
	}
	return perr
}

// runWorktreeSetup runs worktree.setup in ws: its own process group, 30 minutes, output redacted
// into .factory/worktree-setup/<task>.log, under the credential mask when prefix is set.
func (d *daemon) runWorktreeSetup(t *board.Task, ws, setup string, prefix []string) error {
	logDir := filepath.Join(d.e.dir, "worktree-setup")
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return err
	}
	lf, err := os.OpenFile(filepath.Join(logDir, t.TaskID+".log"), os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = lf.Close() }()
	tail := gate.NewTail(2048)
	res, err := worker.Run(context.Background(), worker.Spec{Shell: setup, Prefix: prefix, Dir: ws, Env: gateEnv(), Log: multiW{tail, lf}, Timeout: worktreeSetupTimeout})
	if err != nil {
		return fmt.Errorf("worktree.setup: %v", err)
	}
	if res.TimedOut {
		return fmt.Errorf("worktree.setup timed out after %s", worktreeSetupTimeout)
	}
	if res.Code != 0 {
		return fmt.Errorf("worktree.setup exited %d: %s", res.Code, strings.TrimSpace(string(tail.Bytes())))
	}
	return nil
}

// multiW writes to every writer, ignoring a failing one after the first so the tail never starves.
type multiW []interface{ Write([]byte) (int, error) }

func (m multiW) Write(p []byte) (int, error) {
	for _, w := range m {
		_, _ = w.Write(p)
	}
	return len(p), nil
}

// hydrationDigest fingerprints the hydration state of dir for the gate cache: "" unless
// worktree.copy_ignored or worktree.setup is set; otherwise the sorted relative paths, sizes and
// mtimes of the copy_ignored paths found under dir, plus the configured copy_ignored and setup
// strings. A directory without the copied paths (a --base-dir baseline) digests their absence.
func hydrationDigest(w config.Worktree, dir string) string {
	if len(w.CopyIgnored) == 0 && w.Setup == "" {
		return ""
	}
	var lines []string
	for _, e := range w.CopyIgnored {
		root := filepath.Join(dir, filepath.FromSlash(e))
		_ = filepath.WalkDir(root, func(p string, de fs.DirEntry, err error) error {
			if err != nil {
				return nil // absent or unreadable: nothing to record
			}
			fi, err := de.Info()
			if err != nil || de.IsDir() {
				return nil
			}
			rel, _ := filepath.Rel(dir, p)
			line := filepath.ToSlash(rel) + "\x00" + strconv.FormatInt(fi.Size(), 10) + "\x00" + strconv.FormatInt(fi.ModTime().UnixNano(), 10)
			if fi.Mode()&fs.ModeSymlink != 0 {
				tgt, _ := os.Readlink(p)
				line += "\x00->" + tgt
			}
			lines = append(lines, line)
			return nil
		})
	}
	sort.Strings(lines)
	h := sha256.New()
	for _, l := range lines {
		fmt.Fprintf(h, "f %s\n", l)
	}
	for _, e := range w.CopyIgnored {
		fmt.Fprintf(h, "c %q\n", e)
	}
	fmt.Fprintf(h, "s %q\n", w.Setup)
	return hex.EncodeToString(h.Sum(nil))
}
