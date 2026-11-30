package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// reclaimWorktrees removes the clean .worktrees/<task> directories of released and cancelled
// tasks (code mode only; the caller skips folder mode). It never uses --force: a dirty worktree
// is kept, and so is a cancelled task's worktree whose branch holds commits that exist nowhere
// else (unpushed != 0, -1 included). The local efk/<task> branch is never deleted. Each
// candidate is judged against the live board and d.busy immediately before it is acted on.
func (d *daemon) reclaimWorktrees(ctx context.Context) {
	root, err := filepath.Abs(".")
	if err != nil {
		return
	}
	dir := filepath.Join(root, ".worktrees")
	if fi, err := os.Lstat(dir); err != nil || !fi.IsDir() { // absent, or a symlink: never followed
		return
	}
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range ents {
		if ctx.Err() != nil {
			return
		}
		if !e.IsDir() { // ReadDir types come from lstat: a symlink is not a directory here
			continue
		}
		id := e.Name()
		ws := filepath.Join(dir, id)
		if rel, err := filepath.Rel(dir, ws); err != nil || rel != id || strings.HasPrefix(rel, "..") {
			continue
		}
		d.reclaimOne(ctx, id, ws)
	}
}

func (d *daemon) reclaimOne(ctx context.Context, id, ws string) {
	status, ok := d.reclaimable(ctx, id)
	if !ok {
		return
	}
	if dirtyCount(ws) > 0 {
		d.reclaimSkipped(id, "dirty")
		return
	}
	if status == board.StatusCancelled && unpushed("efk/"+id, detectBase()) != 0 {
		d.reclaimSkipped(id, "unpushed")
		return
	}
	// Re-check right before acting: the status, a claim or an effect may have changed while git ran.
	if _, ok := d.reclaimable(ctx, id); !ok {
		return
	}
	if b, err := gitRun("git", "worktree", "remove", ws); err != nil {
		d.log("worktree_reclaim_failed", id, err, map[string]any{"workspace": ws, "output": string(bytes.TrimSpace(b))})
		return
	}
	if b, err := gitRun("git", "worktree", "prune"); err != nil {
		d.log("worktree_reclaim_failed", id, err, map[string]any{"workspace": ws, "output": string(bytes.TrimSpace(b))})
		return
	}
	d.log("worktree_reclaimed", id, nil, map[string]any{"workspace": ws, "status": status})
}

// reclaimable reads the live board: ok when task id is released or cancelled, has no worker in
// flight, and no effect that is not yet executed or denied references it.
func (d *daemon) reclaimable(ctx context.Context, id string) (string, bool) {
	b, err := d.e.store().Board(ctx)
	if err != nil {
		return "", false
	}
	t, ok := b.Tasks[id]
	if !ok || (t.Status != board.StatusReleased && t.Status != board.StatusCancelled) {
		return "", false
	}
	d.mu.Lock()
	_, busy := d.busy[id]
	d.mu.Unlock()
	if busy {
		return "", false
	}
	for _, ef := range b.Effects {
		if ef.TaskID == id && ef.Status != board.EffectExecuted && ef.Status != board.EffectDenied {
			return "", false
		}
	}
	return t.Status, true
}

// reclaimSkipped logs worktree_reclaim_skipped once per task and reason in this process.
func (d *daemon) reclaimSkipped(id, reason string) {
	key := "reclaim:" + reason + ":" + id
	d.mu.Lock()
	if d.waiting == nil {
		d.waiting = map[string]bool{}
	}
	first := !d.waiting[key]
	d.waiting[key] = true
	d.mu.Unlock()
	if first {
		d.log("worktree_reclaim_skipped", id, nil, map[string]any{"reason": reason})
	}
}
