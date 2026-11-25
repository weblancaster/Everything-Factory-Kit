package cli

import (
	"context"
	"crypto/rand"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"unicode/utf8"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// A folder factory releases nothing: the human approves a verified output where its worker left
// it (`efk approve output:<task>`), or rejects it (`efk reject output:<task>`), and
// outputs/<workflow>/latest names the output approved last. Every run folder stays as a version.
//
// An approval is recorded with the effect events every efk already folds, never a new event type:
// effect_proposed (needs_yes and requires_human, so the reducer refuses any self-approval),
// effect_approved carrying the human's proof, and effect_executed, which moves the task from
// verified_pass to released. Its effect output-<task>-a<attempt> has kind OutputKind, which no
// pack registers: the effect pipeline never proposes, approves or executes it.

// OutputKind is the effect kind that records a folder factory's output approval.
const OutputKind = "output.approve"

// outputPrefix starts the pending item id of a held output: output:<task>.
const outputPrefix = "output:"

// latestName is the entry of outputs/<workflow>/ that names the output approved last.
const latestName = "latest"

// maxRejectReason caps `efk reject --reason` (characters, after trimming).
const maxRejectReason = 500

// outputHeld reports whether t is a folder factory's verified output waiting for the human's yes
// or no: the applied mode is folder, and t passed verify and is not a planner or plan review task.
// These are exactly the tasks the daemon holds (holdOutput).
func outputHeld(applied *config.Config, t *board.Task) bool {
	return applied.Folder() && t != nil && t.Status == board.StatusVerifiedPass && t.Stage != "PLAN" && t.Stage != "PLAN_REVIEW"
}

// outputRel is t's run folder relative to the factory folder, with slashes:
// outputs/<workflow>/<UTC time>-<task>.
func outputRel(t *board.Task) string {
	return path.Join(folderOutputs, taskWorkflow(t), filepath.Base(t.Workspace))
}

func shortSHA(s string) string {
	if len(s) > 7 {
		return s[:7]
	}
	return s
}

// outputItem is the pending item of held output t. Its token binds the task, its attempt, its run
// folder and the verified hash, so a retry, another folder or another verdict is a new item.
func outputItem(t *board.Task) pendingItem {
	rel := outputRel(t)
	c := []byte(fmt.Sprintf("output:%s:%d:%s:%s", t.TaskID, t.Attempt, rel, t.VerifiedSHA))
	return pendingItem{ID: outputPrefix + t.TaskID, What: "approve output " + rel + " (verified " + shortSHA(t.VerifiedSHA) + ")",
		TaskID: t.TaskID, Token: approve.Token(c), content: c}
}

// outputItems lists every held output of b, by id (none unless the applied mode is folder).
func outputItems(b board.Board, applied *config.Config) []pendingItem {
	var items []pendingItem
	for _, t := range b.Tasks {
		if outputHeld(applied, t) {
			items = append(items, outputItem(t))
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items
}

// heldOutput is task id when its output waits for the human (outputHeld); else TASK_NOT_FOUND or
// ILLEGAL_TRANSITION saying why not.
func heldOutput(b board.Board, applied *config.Config, id string) (*board.Task, error) {
	t := b.Tasks[id]
	switch {
	case t == nil:
		return nil, efkerr.New("TASK_NOT_FOUND", "no task "+id)
	case !applied.Folder():
		return nil, efkerr.New("ILLEGAL_TRANSITION", fmt.Sprintf("task %s: only a folder factory (mode: folder) holds outputs for approval; a code factory ships its tasks with efk release", id))
	case !outputHeld(applied, t):
		return nil, efkerr.New("ILLEGAL_TRANSITION", fmt.Sprintf("task %s is %s: no output of it waits for approval (efk pending lists the output:<task> items)", id, t.Status))
	}
	return t, nil
}

// outputEffectID is the effect that records the approval of t's current attempt.
func outputEffectID(t *board.Task) string {
	return "output-" + t.TaskID + "-a" + strconv.Itoa(t.Attempt)
}

// folderHash is a run folder's outputHash, read before the board lock is taken.
type folderHash struct {
	ws, verified string
	attempt      int
	sum          string
	err          error
}

// approveOutput is `efk approve output:<task> --confirm T [--quote Q | --via app]`: the human's
// yes to a held output, as it is in its run folder. The run folder is hashed before the board
// lock is taken (a large output must not hold it); the write then refuses a task that changed
// since (APPROVAL_STALE), a token that does not bind it (the approver's codes), a run folder that
// is no longer the task's (RUN_FOLDER_INVALID) or whose hash is not the verified sha
// (OUTPUT_CHANGED), and records the approval (releaseOutput). Last, still under the lock so
// approvals land in order, it points outputs/<workflow>/latest at the run folder; a failure there
// leaves the approval recorded and is LATEST_NOT_UPDATED. The mode is read from the applied
// config inside the write.
func approveOutput(e *cfgEnv, s store.Store, who eventlog.Actor, id string, in approve.Input, out io.Writer) error {
	ctx := context.Background()
	root, err := folderRoot(e.dir)
	if err != nil {
		return err
	}
	blobs := e.blobs()
	pre, err := s.Board(ctx)
	if err != nil {
		return err
	}
	var h folderHash
	if t := pre.Tasks[id]; t != nil && isRunFolder(root, t, t.Workspace) {
		h = folderHash{ws: t.Workspace, verified: t.VerifiedSHA, attempt: t.Attempt}
		h.sum, h.err = outputHash(t.Workspace)
	}
	var res map[string]any
	err = s.Mutate(ctx, store.Meta{Actor: who}, func(tx *store.Tx) error {
		applied, err := config.AppliedAt(tx.Board.ConfigSHA256, blobs)
		if err != nil {
			return err
		}
		t, err := heldOutput(tx.Board, applied, id)
		if err != nil {
			return err
		}
		item := outputItem(t)
		proof, err := approver.Approve(ctx, item.request(), in)
		if err != nil {
			return err
		}
		rel := outputRel(t)
		if !isRunFolder(root, t, t.Workspace) {
			return efkerr.New("RUN_FOLDER_INVALID", fmt.Sprintf("task %s: %s is not its run folder %s (a real folder, no links)", id, t.Workspace, filepath.Join(root, filepath.FromSlash(rel))))
		}
		if h.ws != t.Workspace || h.attempt != t.Attempt || h.verified != t.VerifiedSHA {
			return efkerr.New("APPROVAL_STALE", fmt.Sprintf("%s: task %s changed while it was being approved; run `efk pending` again", item.What, id))
		}
		if h.err != nil {
			return efkerr.New("RUN_FOLDER_INVALID", "read run folder "+rel+": "+h.err.Error())
		}
		if h.sum != t.VerifiedSHA {
			return efkerr.New("OUTPUT_CHANGED", fmt.Sprintf("run folder %s changed after verify (now %s, verified %s); nothing was approved", rel, shortSHA(h.sum), shortSHA(t.VerifiedSHA)))
		}
		seq, err := releaseOutput(tx, t, rel, proof)
		if err != nil {
			return err
		}
		latest := path.Join(folderOutputs, taskWorkflow(t), latestName)
		res = map[string]any{"approved": outputPrefix + id, "task_id": id, "status": board.StatusReleased, "output": rel,
			"latest": latest, "seq": seq, "approved_via": proof.ApprovedVia}
		form, err := pointLatest(root, taskWorkflow(t), filepath.Base(t.Workspace))
		if err != nil {
			return efkerr.New("LATEST_NOT_UPDATED", fmt.Sprintf("%s%s is approved and task %s released, but %s was not pointed at it: %v", outputPrefix, id, id, latest, err))
		}
		res["latest_form"] = form
		return nil
	})
	if err != nil {
		return err
	}
	return writeJSON(out, res)
}

// releaseOutput records the human's yes to held output t: effect_proposed (needs_yes and
// requires_human), effect_approved with proof, then effect_executed, which releases t. A proposal
// or approval of this attempt that an interrupted approve left behind is reused, never repeated.
// It returns the seq of effect_executed.
func releaseOutput(tx *store.Tx, t *board.Task, rel string, proof eventlog.Approval) (uint64, error) {
	eid := outputEffectID(t)
	ref := eventlog.TaskRef{TaskID: t.TaskID, PlanID: t.PlanID, RunID: t.RunID}
	ef := tx.Board.Effects[eid]
	if ef != nil && (ef.Kind != OutputKind || ef.TaskID != t.TaskID || ef.Attempting ||
		(ef.Status != board.EffectProposed && ef.Status != board.EffectApproved)) {
		return 0, efkerr.New("ILLEGAL_TRANSITION", fmt.Sprintf("effect %s is a %s %s effect of task %q; it cannot record this approval", eid, ef.Status, ef.Kind, ef.TaskID))
	}
	if ef == nil {
		if _, err := tx.Emit("effect_proposed", eventlog.EffectData{TaskRef: ref, EffectID: eid, Kind: OutputKind,
			NeedsYes: true, RequiresHuman: true, Output: rel}); err != nil {
			return 0, err
		}
	}
	if ef == nil || ef.Status == board.EffectProposed {
		if _, err := tx.Emit("effect_approved", eventlog.EffectData{TaskRef: ref, EffectID: eid, Approval: proof}); err != nil {
			return 0, err
		}
	}
	ev, err := tx.Emit("effect_executed", eventlog.EffectData{TaskRef: ref, EffectID: eid, Output: rel})
	return ev.Seq, err
}

// symlinkAt makes a symbolic link through r. Tests swap it to act out a filesystem without links.
var symlinkAt = func(r *os.Root, target, name string) error { return r.Symlink(target, name) }

// pointLatest points outputs/<wf>/latest at dir, a run folder in that workflow folder: a relative
// symbolic link, made under a temporary name and renamed over latest, so a reader sees the old or
// the new target, never neither. Where no link can be made, latest becomes a regular file holding
// dir and a newline, written the same way. A latest that is a folder is never replaced (the
// rename fails). Every step goes through an os.Root at the factory folder root, so nothing is
// written outside it. form is "link" or "file".
func pointLatest(root, wf, dir string) (form string, err error) {
	r, err := os.OpenRoot(root)
	if err != nil {
		return "", err
	}
	defer r.Close()
	wfDir := filepath.Join(folderOutputs, wf)
	tmp := filepath.Join(wfDir, ".latest-"+rand.Text())
	form = "link"
	if lerr := symlinkAt(r, dir, tmp); lerr != nil {
		form = "file"
		f, err := r.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if err != nil {
			return "", fmt.Errorf("no link (%v), no file (%v)", lerr, err)
		}
		_, werr := io.WriteString(f, dir+"\n")
		if cerr := f.Close(); werr == nil {
			werr = cerr
		}
		if werr != nil {
			_ = r.Remove(tmp)
			return "", werr
		}
	}
	if err := r.Rename(tmp, filepath.Join(wfDir, latestName)); err != nil {
		_ = r.Remove(tmp)
		return "", err
	}
	return form, nil
}

// readLatest is the run folder name outputs/<wf>/latest names, and its form: a link's target
// ("link"), or the first line of a small regular file ("file", where links cannot be made). It is
// "" when latest is missing or anything else. It reads through an os.Root at the factory folder
// root, never follows the link and opens nothing but a regular file.
func readLatest(root, wf string) (name, form string) {
	r, err := os.OpenRoot(root)
	if err != nil {
		return "", ""
	}
	defer r.Close()
	p := filepath.Join(folderOutputs, wf, latestName)
	fi, err := r.Lstat(p)
	switch {
	case err != nil:
		return "", ""
	case fi.Mode()&fs.ModeSymlink != 0:
		target, err := r.Readlink(p)
		if err != nil {
			return "", ""
		}
		return target, "link"
	case !fi.Mode().IsRegular():
		return "", ""
	}
	f, err := r.OpenFile(p, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", ""
	}
	defer f.Close()
	if ofi, err := f.Stat(); err != nil || !os.SameFile(fi, ofi) {
		return "", ""
	}
	b, err := io.ReadAll(io.LimitReader(f, 4096))
	if err != nil {
		return "", ""
	}
	line, _, _ := strings.Cut(string(b), "\n")
	return strings.TrimSpace(line), "file"
}

// Reject implements `efk reject output:<task> [--reason R]`: the human's no to a held output. The
// task fails verification with OUTPUT_REJECTED (verified_fail, carrying the applied
// retries.max_attempts), so the daemon redoes it in the same run folder while attempts remain and
// then leaves it blocked_human. An open output effect an interrupted approve left is denied.
// Workers get WORKER_FORBIDDEN, and the reducer takes this move only from a human.
func Reject(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk reject output:<task> [--reason \"<why>\"] [--dir D]")
		if len(args) == 0 || !strings.HasPrefix(args[0], outputPrefix) || args[0] == outputPrefix {
			return usage
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("reject", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		reason := fs.String("reason", "", "why the output is rejected (recorded as the task's message; at most 500 characters)")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
			return usage
		}
		why := strings.TrimSpace(*reason)
		if utf8.RuneCountInString(why) > maxRejectReason {
			return efkerr.New("USAGE", fmt.Sprintf("--reason is at most %d characters", maxRejectReason))
		}
		if isWorker() {
			return efkerr.New("WORKER_FORBIDDEN", "workers cannot reject outputs")
		}
		id := strings.TrimPrefix(args[0], outputPrefix)
		ctx := context.Background()
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		blobs := e.blobs()
		var res map[string]any
		err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
			applied, err := config.AppliedAt(tx.Board.ConfigSHA256, blobs)
			if err != nil {
				return err
			}
			t, err := heldOutput(tx.Board, applied, id)
			if err != nil {
				return err
			}
			msg := "output " + outputRel(t) + " rejected"
			if why != "" {
				msg += ": " + why
			}
			if _, err := tx.Emit("verified_fail", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: t.RunID, PlanID: t.PlanID, Role: t.Role},
				ErrorCode: board.OutputRejected, Message: msg, MaxAttempts: applied.Retries.MaxAttempts}); err != nil {
				return err
			}
			var open []string
			for eid, ef := range tx.Board.Effects {
				if ef.Kind == OutputKind && ef.TaskID == id && (ef.Status == board.EffectProposed || (ef.Status == board.EffectApproved && !ef.Attempting)) {
					open = append(open, eid)
				}
			}
			sort.Strings(open)
			for _, eid := range open {
				if _, err := tx.Emit("effect_denied", eventlog.EffectData{EffectID: eid, Reasons: []string{"output of task " + id + " rejected"}}); err != nil {
					return err
				}
			}
			nt := tx.Board.Tasks[id]
			res = map[string]any{"rejected": outputPrefix + id, "task_id": id, "status": nt.Status, "error_code": board.OutputRejected, "attempt": nt.Attempt}
			return nil
		})
		if err != nil {
			return err
		}
		return writeJSON(out, res)
	}
}

// taskOutput is a folder factory task's output for `efk task show`: its run folder relative to
// the factory folder, and whether outputs/<workflow>/latest names it (as a link, or as the file
// EFK writes where links cannot be made). ok is false for a task whose workspace is no run folder.
func taskOutput(factoryDir string, t *board.Task) (rel string, latest, ok bool) {
	root, err := folderRoot(factoryDir)
	if err != nil || t.Workspace == "" || !isRunFolder(root, t, t.Workspace) {
		return "", false, false
	}
	name, _ := readLatest(root, taskWorkflow(t))
	return outputRel(t), name != "" && name == filepath.Base(t.Workspace), true
}
