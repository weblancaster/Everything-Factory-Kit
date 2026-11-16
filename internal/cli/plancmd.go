package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// Plan implements `efk plan add <file> | show <id>`. A plan added by a human (never a worker)
// is approved and its tasks queued in one write: adding it IS the human's go-ahead. Effects the
// tasks propose are still gated by policy and approvals. Task ids are <plan>.<task>.
func Plan(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk plan add <file.md|file.yaml> | show <plan_id> | approve <plan_id> --confirm <token> [--quote Q] | reject <plan_id> [--quote Q]  [--dir D]")
		if len(args) < 2 {
			return usage
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("plan", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		confirm, quote := approvalFlags(fs)
		if err := fs.Parse(args[2:]); err != nil || fs.NArg() > 0 {
			return usage
		}
		switch args[0] {
		case "approve", "reject":
			return e.decidePlan(args[0], args[1], *confirm, *quote, out)
		case "add":
			b, err := os.ReadFile(args[1])
			if err != nil {
				return efkerr.New("PLAN_INVALID", err.Error())
			}
			return e.addPlan(args[1], b, out)
		case "show":
			return e.showPlan(args[1], out)
		}
		return usage
	}
}

// TaskAdd implements `efk task add <id> "<description>" [--role R]`: a one-task plan.
func TaskAdd(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk task add <task_id> \"<description>\" [--role R] [--dir D]")
		if len(args) < 3 || args[0] != "add" {
			return usage
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("task", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		role := fs.String("role", "", "role (default: the config's PRODUCE role)")
		if err := fs.Parse(args[3:]); err != nil || fs.NArg() > 0 {
			return usage
		}
		p := plan.Plan{ID: args[1], Tasks: []plan.Task{{ID: "do", Role: *role, Description: args[2]}}}
		b, _ := json.Marshal(p)
		return e.addPlan(args[1]+".yaml", b, out)
	}
}

// produceRole is the default role for plan tasks: the first (sorted) PRODUCE role, else the
// first role that names no stage.
func produceRole(c *config.Config) string {
	var ids, unstaged []string
	for id, r := range c.Roles {
		if r.Stage == "PRODUCE" {
			ids = append(ids, id)
		} else if r.Stage == "" {
			unstaged = append(unstaged, id)
		}
	}
	if len(ids) == 0 {
		ids = unstaged
	}
	sort.Strings(ids)
	if len(ids) == 0 {
		return ""
	}
	return ids[0]
}

func (e *cfgEnv) addPlan(name string, body []byte, out io.Writer) error {
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot add plans; propose follow-up work in result.json summary")
	}
	ctx := context.Background()
	_, applied, _, err := e.load(ctx)
	if err != nil {
		return err
	}
	if applied == nil {
		return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
	}
	p, err := plan.Parse(name, body, produceRole(applied))
	if err != nil {
		return err
	}
	for _, t := range p.Tasks {
		if _, ok := applied.Roles[t.Role]; !ok {
			return efkerr.New("PLAN_INVALID", fmt.Sprintf("task %s: role %q is not in the applied config", t.ID, t.Role))
		}
	}
	canon, _ := json.Marshal(p)
	sha, err := e.blobs().Put(canon)
	if err != nil {
		return err
	}
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	var ids []string
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		if pl := tx.Board.Plans[p.ID]; pl != nil {
			return efkerr.New("PLAN_EXISTS", "plan "+p.ID+" already added ("+pl.Status+"); give the new plan another id")
		}
		ref := eventlog.TaskRef{PlanID: p.ID, Tier: p.Tier}
		if _, err := tx.Emit("plan_added", eventlog.PlanData{TaskRef: ref, PlanSHA256: sha}); err != nil {
			return err
		}
		if _, err := tx.Emit("plan_approved", eventlog.PlanData{TaskRef: ref, PlanSHA256: sha, ApprovedVia: "plan_add"}); err != nil {
			return err
		}
		for _, t := range p.Tasks {
			id := p.ID + "." + t.ID
			if tx.Board.Tasks[id] != nil {
				return efkerr.New("PLAN_EXISTS", "task "+id+" already exists")
			}
			if _, err := tx.Emit("task_queued", eventlog.TaskRef{PlanID: p.ID, TaskID: id, Role: t.Role, Tier: p.Tier,
				Stage: applied.Roles[t.Role].Stage}); err != nil {
				return err
			}
			ids = append(ids, id)
		}
		return nil
	})
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"plan_id": p.ID, "plan_sha256": sha, "tier": p.Tier, "queued": ids})
}

// LoadPlan returns the plan recorded for planID (the blob bound at plan_add).
func LoadPlan(b board.Board, blobs eventlog.Blobs, planID string) (plan.Plan, error) {
	var p plan.Plan
	pl := b.Plans[planID]
	if pl == nil {
		return p, efkerr.New("PLAN_NOT_FOUND", "no plan "+planID)
	}
	raw, err := blobs.Get(pl.PlanSHA256)
	if err != nil {
		return p, err
	}
	return p, json.Unmarshal(raw, &p)
}

// taskDescription is the plan text for task t ("" when it has no plan, e.g. seeded tasks).
func taskDescription(b board.Board, blobs eventlog.Blobs, t *board.Task) string {
	if t.PlanID == "" {
		return ""
	}
	p, err := LoadPlan(b, blobs, t.PlanID)
	if err != nil {
		return ""
	}
	pt, _ := p.Find(strings.TrimPrefix(t.TaskID, t.PlanID+"."))
	return pt.Description
}

func (e *cfgEnv) showPlan(id string, out io.Writer) error {
	ctx := context.Background()
	b, err := e.store().Board(ctx)
	if err != nil {
		return err
	}
	p, err := LoadPlan(b, e.blobs(), id)
	if err != nil {
		return err
	}
	status := map[string]string{}
	for _, t := range p.Tasks {
		if bt := b.Tasks[id+"."+t.ID]; bt != nil {
			status[t.ID] = bt.Status
		}
	}
	res := map[string]any{"plan": p, "status": b.Plans[id].Status, "tasks": status}
	if r := b.Plans[id].Review; r != nil {
		res["review"] = r
	}
	return writeJSON(out, res)
}
