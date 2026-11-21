package cli

import (
	"context"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"sort"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

const taskAutoApproveUsage = "efk task auto-approve <task_id> on|off [--up-to reversible|irreversible|financial] [--confirm <token> [--quote Q | --via app]] [--dir D]"

func taskClosed(t *board.Task) bool {
	return t.Status == board.StatusReleased || t.Status == board.StatusCancelled
}

// autoApproveItem is the approval item for turning a task's auto-approve flag on or off at a
// ceiling. The token binds to the task's AutoApproveSeq, so any later change makes it stale.
func autoApproveItem(t *board.Task, enabled bool, ceiling string) pendingItem {
	mode := "off"
	if enabled {
		mode = "on"
	}
	c := []byte(fmt.Sprintf("task_auto_approve:%s:%s:%s:%d", t.TaskID, mode, ceiling, t.AutoApproveSeq))
	what := fmt.Sprintf("turn auto-approve off for task %s", t.TaskID)
	if enabled {
		what = fmt.Sprintf("let agents self-approve up to %s effects for task %s", ceiling, t.TaskID)
	}
	return pendingItem{ID: "task_auto_approve:" + t.TaskID, What: what, Token: approve.Token(c), content: c, TaskID: t.TaskID}
}

// taskAutoApprove implements `efk task auto-approve`: a read-only preview, or with --confirm the
// human-approved change of the task's flag.
func taskAutoApprove(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", taskAutoApproveUsage)
	if len(args) < 2 || args[0] == "" || args[0][0] == '-' || (args[1] != "on" && args[1] != "off") {
		return usage
	}
	id, mode := args[0], args[1]
	fs := flag.NewFlagSet("task auto-approve", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	upTo := fs.String("up-to", board.CeilingReversible, "highest reversibility agents may self-approve: reversible|irreversible|financial")
	confirm, quote := approvalFlags(fs)
	via := viaFlag(fs)
	if err := fs.Parse(args[2:]); err != nil || fs.NArg() > 0 {
		return usage
	}
	if _, ok := board.CeilingRank(*upTo); !ok || *upTo == "" {
		return efkerr.New("USAGE", fmt.Sprintf("--up-to must be reversible, irreversible or financial (got %q)", *upTo))
	}
	enabled := mode == "on"
	ctx := context.Background()
	d := filepath.Clean(*dir)
	s := store.Open(d, store.Options{})
	defer func() { _ = s.Close(ctx) }()

	if *confirm == "" {
		b, err := s.Board(ctx)
		if err != nil {
			return err
		}
		t := b.Tasks[id]
		if t == nil {
			return taskNotFound(id)
		}
		return writeJSON(out, autoApprovePreview(b, t, enabled, *upTo, eventlog.Blobs{Dir: filepath.Join(d, "blobs", "sha256")}))
	}

	var seq uint64
	if err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		t := tx.Board.Tasks[id]
		if t == nil {
			return taskNotFound(id)
		}
		if taskClosed(t) {
			return efkerr.New("TASK_CLOSED", fmt.Sprintf("task %s is %s", id, t.Status))
		}
		proof, err := approver.Approve(ctx, autoApproveItem(t, enabled, *upTo).request(), approve.Input{Confirm: *confirm, Quote: *quote, Via: *via})
		if err != nil {
			return err
		}
		e, err := tx.Emit("task_auto_approve_set", eventlog.AutoApproveData{
			TaskRef: eventlog.TaskRef{TaskID: id}, Enabled: enabled, Ceiling: *upTo, Approval: proof,
		})
		seq = e.Seq
		return err
	}); err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"task_id": id, "enabled": enabled, "ceiling": *upTo, "seq": seq})
}

func autoApprovePreview(b board.Board, t *board.Task, enabled bool, ceiling string, blobs eventlog.Blobs) map[string]any {
	res := map[string]any{"task_id": t.TaskID, "enabled": enabled, "ceiling": ceiling, "closed": taskClosed(t)}
	item := autoApproveItem(t, enabled, ceiling)
	res["what"] = item.What
	applied, err := config.AppliedAt(b.ConfigSHA256, blobs)
	if err != nil {
		applied = nil
	}
	res["self_approve_applied"], res["kinds_forced_false"] = selfApproveApplied(applied)
	if taskClosed(t) {
		res["token"] = nil
		res["next"] = fmt.Sprintf("task %s is %s and can no longer change; queue a new task instead", t.TaskID, t.Status)
		return res
	}
	res["token"] = item.Token
	res["next"] = fmt.Sprintf("a human runs: efk task auto-approve %s %s --up-to %s --confirm %s [--quote \"<your words>\" | --via app]", t.TaskID, map[bool]string{true: "on", false: "off"}[enabled], ceiling, item.Token)
	return res
}

// taskAutoApproveView is the auto_approve object in `efk task show`.
func taskAutoApproveView(t *board.Task) map[string]any {
	v := map[string]any{"enabled": t.AutoApprove.Enabled, "ceiling": t.AutoApprove.Ceiling, "closed": taskClosed(t)}
	v["set_by"], v["set_at"] = t.AutoApprove.SetBy, nil
	if !t.AutoApprove.SetAt.IsZero() {
		v["set_at"] = t.AutoApprove.SetAt
	}
	return v
}

// selfApproveApplied is what the applied config already lets agents self-approve, by
// reversibility, and the kinds it pins to false (a task flag or request grant never widens those).
func selfApproveApplied(applied *config.Config) (map[string]bool, []string) {
	sa := map[string]bool{}
	for _, r := range []string{"reversible", "irreversible", "financial"} {
		sa[r] = config.SelfApproveAllowed(nil, "", r)
		if applied != nil {
			sa[r] = config.SelfApproveAllowed(applied, "", r)
		}
	}
	forced := []string{}
	if applied != nil {
		for k, e := range applied.Effects {
			if e.SelfApprove == "false" {
				forced = append(forced, k)
			}
		}
		sort.Strings(forced)
	}
	return sa, forced
}
