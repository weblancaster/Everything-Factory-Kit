package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"time"
	"unicode"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/routine"
	"github.com/weblancaster/Everything-Factory-Kit/internal/schedule"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// routineStdin is what `-` reads; tests swap it.
var routineStdin io.Reader = os.Stdin

// routineNow stamps a routine's approve and resume events, whose time is the cursor the first
// firing counts from; nil is the store's clock. A test seam, like daemon.now.
var routineNow func() time.Time

// routineItems lists routines awaiting a human yes: a draft (approve) or a paused one (resume).
// The token binds id, file sha, status and the routine's latest event seq, so any edit or state
// change retires it.
func routineItems(b board.Board) []pendingItem {
	var items []pendingItem
	for id, r := range b.Routines {
		verb := ""
		switch r.Status {
		case "draft":
			verb = "approve"
		case "paused":
			verb = "resume"
		default:
			continue
		}
		c := []byte(fmt.Sprintf("routine:%s:%s:%s:%d", id, r.SHA256, r.Status, r.Seq))
		what := fmt.Sprintf("%s routine %s (%s, %s, tier %s, %d tasks; efk routine show %s)", verb, id, schedule.Describe(r.Schedule), r.Timezone, r.Tier, r.TaskCount, id)
		if r.Precheck != "" {
			what += "; runs precheck: " + showCommand(r.Precheck)
		}
		items = append(items, pendingItem{ID: "routine:" + id, Token: approve.Token(c), content: c, Tier: r.Tier, TaskCount: r.TaskCount, Precheck: r.Precheck, What: what})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items
}

// showCommand is cmd as the approver reads it: verbatim, or quoted when it holds a character that
// could hide part of it on a terminal (newline, escape, other control or non-printing runes).
func showCommand(cmd string) string {
	for _, r := range cmd {
		if r != ' ' && !unicode.IsPrint(r) {
			return strconv.Quote(cmd)
		}
	}
	return cmd
}

// routinePrecheckItems lists each approved routine whose precheck failed 3 times in a row. No token:
// there is nothing to approve; the human fixes or pauses the routine.
func routinePrecheckItems(b board.Board) []pendingItem {
	var items []pendingItem
	for id, r := range b.Routines {
		if r.Status != "approved" || r.ConsecutivePrecheckFailures < precheckStreakAlert {
			continue
		}
		items = append(items, pendingItem{ID: "routine-precheck:" + id, ErrorCode: "PRECHECK_FAILED", Precheck: r.Precheck,
			What: fmt.Sprintf("routine %s precheck failed %d times in a row (PRECHECK_FAILED); fix it with efk routine edit %s or stop it with efk routine pause %s", id, r.ConsecutivePrecheckFailures, id, id)})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items
}

func producerRoles(c *config.Config) routine.Roles {
	return func(role string) (bool, bool) {
		r, ok := c.Roles[role]
		return ok, ok && (r.Stage == "" || r.Stage == "PRODUCE")
	}
}

func readRoutineFile(arg string) ([]byte, error) {
	var r io.Reader = routineStdin
	if arg != "-" {
		f, err := os.Open(arg)
		if err != nil {
			return nil, efkerr.New("ROUTINE_INVALID", err.Error())
		}
		defer f.Close()
		r = f
	}
	b, err := io.ReadAll(io.LimitReader(r, routine.MaxFileBytes+1))
	if err != nil {
		return nil, efkerr.New("ROUTINE_INVALID", err.Error())
	}
	return b, nil
}

// routineRun is the next-run view of one routine.
type routineView struct {
	ID               string      `json:"id"`
	Status           string      `json:"status"`
	Schedule         string      `json:"schedule"`
	Timezone         string      `json:"timezone"`
	Tier             string      `json:"tier"`
	TaskCount        int         `json:"task_count"`
	NextUnix         *int64      `json:"next_unix"`
	LastDueUnix      *int64      `json:"last_due_unix"`
	LastPlanID       *string     `json:"last_plan_id"`
	LastRunStatus    *string     `json:"last_run_status"`
	LastSkip         *string     `json:"last_skip_reason"`
	Text             string      `json:"text,omitempty"`
	Title            string      `json:"title,omitempty"`
	Context          string      `json:"context,omitempty"`
	Tasks            []plan.Task `json:"tasks,omitempty"`
	Precheck         string      `json:"precheck,omitempty"`
	PrecheckTimeout  string      `json:"precheck_timeout,omitempty"`
	PrecheckFailures int         `json:"consecutive_precheck_failures,omitempty"`
}

func lastRunStatus(b board.Board, planID string) *string {
	if planID == "" {
		return nil
	}
	running, blocked, released := false, false, false
	for _, t := range b.Tasks {
		if t.PlanID != planID {
			continue
		}
		switch t.Status {
		case board.StatusReleased:
			released = true
		case board.StatusCancelled:
		case board.StatusBlockedHuman:
			blocked = true
		default:
			running = true
		}
	}
	s := "cancelled"
	switch {
	case running:
		s = "running"
	case blocked:
		s = "blocked"
	case released:
		s = "released"
	}
	return &s
}

func viewOf(b board.Board, r *board.Routine) routineView {
	v := routineView{ID: r.RoutineID, Status: r.Status, Schedule: r.Schedule, Timezone: r.Timezone, Tier: r.Tier, TaskCount: r.TaskCount,
		Precheck: r.Precheck, PrecheckTimeout: r.PrecheckTimeout, PrecheckFailures: r.ConsecutivePrecheckFailures}
	v.Text = schedule.Describe(r.Schedule)
	if r.Status == "approved" {
		if s, err := schedule.Parse(r.Schedule); err == nil {
			if loc, err := schedule.ValidZone(r.Timezone); err == nil {
				if n, ok := routine.NextAfter(s, loc, max(r.CursorUnix, r.LastDueUnix)); ok {
					u := n.Unix()
					v.NextUnix = &u
				}
			}
		}
	}
	if r.LastPlanID != "" {
		d, p := r.LastDueUnix, r.LastPlanID
		v.LastDueUnix, v.LastPlanID = &d, &p
		v.LastRunStatus = lastRunStatus(b, p)
	}
	if r.LastSkipReason != "" && r.SkipDueUnix > r.LastDueUnix {
		s := r.LastSkipReason
		v.LastSkip = &s
	}
	return v
}

// Routine implements `efk routine add|edit|approve|pause|resume|list|show|preview`.
func Routine(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk routine add <file|-> | edit <id> <file|-> | approve <id> --confirm T [--quote Q | --via app] | pause <id> | resume <id> --confirm T [--quote Q | --via app] | list [--json] | show <id> [--json] | preview --schedule S [--timezone Z] [--json]  [--dir D]")
		if len(args) < 1 {
			return usage
		}
		verb, rest := args[0], args[1:]
		var pos []string
		for len(rest) > 0 && (len(rest[0]) == 0 || rest[0][0] != '-' || rest[0] == "-") {
			pos = append(pos, rest[0])
			rest = rest[1:]
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("routine", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		confirm, quote := approvalFlags(fs)
		via := viaFlag(fs)
		_ = fs.Bool("json", true, "JSON output (always)")
		sched := fs.String("schedule", "", "cron expression (preview)")
		tz := fs.String("timezone", "", "IANA zone (preview)")
		if err := fs.Parse(rest); err != nil || fs.NArg() > 0 {
			return usage
		}
		need := map[string]int{"add": 1, "edit": 2, "approve": 1, "pause": 1, "resume": 1, "list": 0, "show": 1, "preview": 0}
		if n, ok := need[verb]; !ok || len(pos) != n {
			return usage
		}
		ctx := context.Background()
		switch verb {
		case "add", "edit", "approve", "resume":
			if isWorker() {
				return efkerr.New("WORKER_FORBIDDEN", "workers cannot "+verb+" routines")
			}
		}
		switch verb {
		case "preview":
			return routinePreview(*sched, *tz, out)
		case "list", "show":
			s := e.store()
			defer func() { _ = s.Close(ctx) }()
			b, err := s.Board(ctx)
			if err != nil {
				return err
			}
			if verb == "list" {
				ids := make([]string, 0, len(b.Routines))
				for id := range b.Routines {
					ids = append(ids, id)
				}
				sort.Strings(ids)
				list := []routineView{}
				for _, id := range ids {
					v := viewOf(b, b.Routines[id])
					v.Text = ""
					list = append(list, v)
				}
				return writeJSON(out, list)
			}
			r := b.Routines[pos[0]]
			if r == nil {
				return efkerr.New("ROUTINE_NOT_FOUND", "no routine "+pos[0])
			}
			v := viewOf(b, r)
			raw, err := e.blobs().Get(r.SHA256)
			if err != nil {
				return err
			}
			var f routine.File
			if err := json.Unmarshal(raw, &f); err != nil {
				return err
			}
			v.Tasks, v.Title, v.Context = f.Tasks, f.Title, f.Context
			return writeJSON(out, v)
		case "pause":
			s := e.store()
			defer func() { _ = s.Close(ctx) }()
			var d eventlog.RoutineData
			err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
				r := tx.Board.Routines[pos[0]]
				if r == nil {
					return efkerr.New("ROUTINE_NOT_FOUND", "no routine "+pos[0])
				}
				if r.Status != "approved" {
					return efkerr.New("ROUTINE_INVALID", "routine "+pos[0]+" is "+r.Status+"; only an approved routine can be paused")
				}
				d = eventlog.RoutineData{RoutineID: r.RoutineID, RoutineSHA256: r.SHA256}
				_, err := tx.Emit("routine_paused", d)
				return err
			})
			if err != nil {
				return err
			}
			return writeJSON(out, map[string]any{"routine_id": pos[0], "status": "paused"})
		case "approve", "resume":
			return e.decideRoutine(verb, pos[0], *confirm, *quote, *via, out)
		}
		// add | edit
		_, applied, _, err := e.load(ctx)
		if err != nil {
			return err
		}
		if applied == nil {
			return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
		}
		body, err := readRoutineFile(pos[len(pos)-1])
		if err != nil {
			return err
		}
		f, err := routine.Parse(body, produceRole(applied), producerRoles(applied))
		if err != nil {
			return err
		}
		if verb == "edit" && f.ID != pos[0] {
			return efkerr.New("ROUTINE_INVALID", fmt.Sprintf("the file's id %q must equal %q", f.ID, pos[0]))
		}
		sha, err := e.blobs().Put(routine.Canonical(f))
		if err != nil {
			return err
		}
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		typ := "routine_" + map[string]string{"add": "added", "edit": "edited"}[verb]
		err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
			cur := tx.Board.Routines[f.ID]
			switch {
			case verb == "add" && cur != nil:
				return efkerr.New("ROUTINE_EXISTS", "routine "+f.ID+" already exists; change it with `efk routine edit`")
			case verb == "edit" && cur == nil:
				return efkerr.New("ROUTINE_NOT_FOUND", "no routine "+f.ID)
			}
			_, err := tx.Emit(typ, eventlog.RoutineData{RoutineID: f.ID, RoutineSHA256: sha, Schedule: f.Schedule, Timezone: f.Timezone, Tier: f.Tier, TaskCount: len(f.Tasks), Precheck: f.Precheck, PrecheckTimeout: f.PrecheckTimeout})
			return err
		})
		if err != nil {
			return err
		}
		return writeJSON(out, map[string]any{"routine_id": f.ID, "status": "draft", "sha256": sha, "schedule": f.Schedule, "timezone": f.Timezone, "tier": f.Tier, "task_count": len(f.Tasks)})
	}
}

func routinePreview(expr, tz string, out io.Writer) error {
	s, err := schedule.Parse(expr)
	if err != nil {
		return err
	}
	if tz == "" {
		tz = schedule.LocalZone()
	}
	loc, err := schedule.ValidZone(tz)
	if err != nil {
		return err
	}
	next := []string{}
	cur := time.Now().UTC()
	for len(next) < 3 {
		n, ok := s.NextIn(cur, loc)
		if !ok {
			break
		}
		next, cur = append(next, n.Format(time.RFC3339)), n
	}
	return writeJSON(out, map[string]any{"text": s.Describe(expr), "next": next})
}

// decideRoutine is `routine approve|resume <id> --confirm T`: a human's yes on a draft or paused
// routine. The cursor moves to now, so the first firing is after the approval.
func (e *cfgEnv) decideRoutine(verb, id, confirm, quote, via string, out io.Writer) error {
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	want, typ := map[string]string{"approve": "draft", "resume": "paused"}[verb], "routine_"+map[string]string{"approve": "approved", "resume": "resumed"}[verb]
	err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s), Now: routineNow}, func(tx *store.Tx) error {
		r := tx.Board.Routines[id]
		if r == nil {
			return efkerr.New("ROUTINE_NOT_FOUND", "no routine "+id)
		}
		if r.Status != want {
			return efkerr.New("ROUTINE_INVALID", fmt.Sprintf("routine %s is %s; %s needs %s", id, r.Status, verb, want))
		}
		var item pendingItem
		for _, it := range routineItems(tx.Board) {
			if it.ID == "routine:"+id {
				item = it
			}
		}
		proof, err := approver.Approve(ctx, item.request(), approve.Input{Confirm: confirm, Quote: quote, Via: via})
		if err != nil {
			return err
		}
		_, err = tx.Emit(typ, eventlog.RoutineData{RoutineID: id, RoutineSHA256: r.SHA256, Approval: proof})
		return err
	})
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"routine_id": id, "status": "approved"})
}
