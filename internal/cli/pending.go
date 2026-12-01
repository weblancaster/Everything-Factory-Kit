package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// pendingItem is one thing waiting for a human yes. Content is what the token binds to.
type pendingItem struct {
	ID      string `json:"id"`
	What    string `json:"what"`
	Token   string `json:"token,omitempty"`
	content []byte
	runID   string // review-stuck: the blocked review's run (for LogLine)
	// Review fields are set for a reviewed plan.
	ReviewVerdict string `json:"review_verdict,omitempty"`
	Blockers      int    `json:"blockers,omitempty"`
	// TaskID is the task an effect belongs to (effect items only; empty if none).
	TaskID string `json:"task_id,omitempty"`
	// ErrorCode is set for a blocked_human task and a stuck review.
	ErrorCode string `json:"error_code,omitempty"`
	// LogLine is the first line of a stuck review's last worker.log (review-stuck items only).
	LogLine string `json:"log_line,omitempty"`
	// Tier and TaskCount describe a routine awaiting approval or resume.
	Tier      string `json:"tier,omitempty"`
	TaskCount int    `json:"task_count,omitempty"`
	// Precheck is the exact shell command a routine runs before each firing (routine items).
	Precheck string `json:"precheck,omitempty"`
	// Self-approved effects waiting to execute are listed for visibility (no token: nothing to approve).
	SelfApproved      bool   `json:"self_approved,omitempty"`
	SelfApproveReason string `json:"self_approve_reason,omitempty"`
	ApprovedBy        string `json:"approved_by,omitempty"`
	Justification     string `json:"justification,omitempty"`
}

func (p pendingItem) request() approve.Request {
	return approve.Request{ID: p.ID, What: p.What, Content: p.content}
}

func killswitchItem(b board.Board) pendingItem {
	c := []byte(fmt.Sprintf("killswitch_off:%d", b.KillswitchSeq))
	return pendingItem{ID: "killswitch", What: "release the killswitch", Token: approve.Token(c), content: c}
}

func configItem(file *config.Config, n int) pendingItem {
	c := config.SafetyBlob(file)
	return pendingItem{ID: "config", What: fmt.Sprintf("apply %d safety config changes (efk config diff)", n), Token: approve.Token(c), content: c}
}

// pendingItems lists every item awaiting approval. file may be nil (no/invalid config). An effect
// is listed while effect.NeedsYesNow holds: its recorded requirement or the applied policy
// (applied's floors) asks for a yes. reg and blobs resolve its kind and params. A folder factory's
// held outputs are output:<task> items (outputItems); their approval effects are never listed.
func pendingItems(b board.Board, file, applied *config.Config, reg *effect.Registry, blobs eventlog.Blobs) []pendingItem {
	var items []pendingItem
	if file != nil {
		if n := len(config.Diff(file, applied)); n > 0 {
			items = append(items, configItem(file, n))
		}
	}
	if b.Killswitch {
		items = append(items, killswitchItem(b))
	}
	var effects []pendingItem
	pol := policyFor(applied)
	for id, ef := range b.Effects {
		// A parked task's merge is not approvable until a human unblocks it.
		if t := b.Tasks[ef.TaskID]; t != nil && t.Status == board.StatusBlockedHuman {
			continue
		}
		if ef.Kind == OutputKind {
			continue // approved only as its output:<task> item, never as an effect
		}
		if effect.NeedsYesNow(*ef, reg, blobs, b, pol) {
			c := []byte(id + ":" + ef.ParamsSHA256)
			effects = append(effects, pendingItem{ID: "effect:" + id, What: "execute " + ef.Kind + " " + id, TaskID: ef.TaskID, Token: approve.Token(c), content: c})
		}
	}
	sort.Slice(effects, func(i, j int) bool { return effects[i].ID < effects[j].ID })
	if applied != nil {
		items = append(items, improveItems(b, applied)...)
	}
	items = append(append(items, blockedItems(b)...), draftPlanItems(b, applied)...)
	items = append(items, reviewStuckItems(b, applied)...)
	items = append(items, routinePrecheckItems(b)...)
	return append(items, append(append(routineItems(b), outputItems(b, applied)...), effects...)...)
}

// reviewStuckItems lists each draft plan whose review task is blocked (e.g. NO_RESULT after the
// automatic retry): the human retries it with efk unblock. No token: there is nothing to approve.
// A blocked_human review is already a task: item (blockedItems).
func reviewStuckItems(b board.Board, applied *config.Config) []pendingItem {
	if reviewRole(applied) == "" {
		return nil
	}
	var items []pendingItem
	for id, p := range b.Plans {
		if p.Status != "draft" && p.Status != "reviewed" {
			continue
		}
		rt := b.Tasks[reviewTaskID(id)]
		if rt == nil || rt.Stage != "PLAN_REVIEW" || rt.Status != board.StatusBlocked {
			continue
		}
		code := rt.LastError
		if code == "" {
			code = "blocked"
		}
		items = append(items, pendingItem{ID: "review-stuck:" + id, ErrorCode: rt.LastError, TaskID: rt.TaskID,
			What: "plan " + id + " review is stuck (" + code + "); retry it: efk unblock " + rt.TaskID, runID: rt.RunID})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items
}

// withLogLines fills LogLine on review-stuck items from the run's worker.log (confined read).
func withLogLines(items []pendingItem, factoryDir string) []pendingItem {
	for i := range items {
		if items[i].runID != "" && strings.HasPrefix(items[i].ID, "review-stuck:") {
			items[i].LogLine = firstLogLine(filepath.Clean(factoryDir), items[i].runID)
		}
	}
	return items
}

// blockedItems lists each blocked_human task with its error code and message: the human has to
// unblock or cancel it. No token: there is nothing to approve.
func blockedItems(b board.Board) []pendingItem {
	var items []pendingItem
	for id, t := range b.Tasks {
		if t.Status != board.StatusBlockedHuman {
			continue
		}
		what := "task " + id + " is blocked_human"
		if t.LastError != "" {
			what += " (" + t.LastError + ")"
		}
		if t.LastMessage != "" {
			what += ": " + t.LastMessage
		}
		act := "; efk unblock or efk cancel it"
		if t.LastError == "DEPENDENCY_CANCELLED" || t.LastError == "DEPENDENCY_BASE_UNKNOWN" || t.LastError == "DEPENDENCY_BASE_MISMATCH" {
			act = "; efk cancel it and re-plan"
		}
		items = append(items, pendingItem{ID: "task:" + id, What: what + act, ErrorCode: t.LastError})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items
}

// selfApprovedItems lists self-approved effects not yet executed, with their justification.
func selfApprovedItems(b board.Board) []pendingItem {
	var items []pendingItem
	for id, ef := range b.Effects {
		if ef.Status == board.EffectApproved && ef.ApprovedVia == "self" {
			items = append(items, pendingItem{ID: "effect:" + id, What: "execute " + ef.Kind + " " + id + " (self-approved)",
				SelfApproved: true, ApprovedBy: ef.ApprovedBy, Justification: ef.Justification, SelfApproveReason: ef.SelfApproveReason})
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items
}

func approvalFlags(fs *flag.FlagSet) (*string, *string) {
	return fs.String("confirm", "", "token shown by `efk pending` for this item"),
		fs.String("quote", "", "the human's exact words (required when not at a terminal)")
}

// viaFlag adds `--via app`: the desktop app's approval channel (no terminal, no quote).
func viaFlag(fs *flag.FlagSet) *string {
	return fs.String("via", "", "approval channel: app (the desktop app; takes no --quote)")
}

// Pending implements `efk pending`: one JSON object per item awaiting approval.
func Pending(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("pending", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk pending [--dir D] [--config F]")
		}
		ctx := context.Background()
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		b, err := s.Board(ctx)
		if err != nil {
			return err
		}
		var file, applied *config.Config
		if _, statErr := os.Stat(e.file()); statErr == nil {
			if file, applied, _, err = e.load(ctx); err != nil {
				return err
			}
		}
		for _, it := range append(withLogLines(pendingItems(b, file, applied, reg, e.blobs()), e.dir), selfApprovedItems(b)...) {
			if err := writeJSON(out, it); err != nil {
				return err
			}
		}
		return nil
	}
}

// Approve implements `efk approve effect:<id> --confirm T [--quote Q]` for a human, and
// `efk approve effect:<id> --justify "<why>"` for an agent approving its own effect (only where
// the APPLIED config allows self-approval for the kind; see config.SelfApproveAllowed). A folder
// factory's held output is approved by a human only: `efk approve output:<task> --confirm T`
// (approveOutput); an agent's --justify on it is APPROVAL_FROM_WORKER.
func Approve(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk approve effect:<id> --confirm <token> [--quote \"<human words>\" | --via app] | effect:<id> --justify \"<why>\" (agents) | output:<task> --confirm <token> [--quote \"<human words>\" | --via app]  (config: efk apply; killswitch: efk killswitch off)")
		output := len(args) > 0 && strings.HasPrefix(args[0], outputPrefix)
		if len(args) == 0 || (!strings.HasPrefix(args[0], "effect:") && !output) || args[0] == outputPrefix {
			return usage
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("approve", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		confirm, quote := approvalFlags(fs)
		via := viaFlag(fs)
		justify := fs.String("justify", "", "agents: why this effect is safe and needed (self-approval)")
		if err := fs.Parse(args[1:]); err != nil {
			return efkerr.New("USAGE", err.Error())
		}
		ctx := context.Background()
		// A masked worker cannot write .factory: its self-approval is recorded by the kernel (efk
		// next) over EFK_KERNEL_SOCK. Without the socket the approval runs here, as before.
		if sock := os.Getenv("EFK_KERNEL_SOCK"); sock != "" && isWorker() && !output && strings.TrimSpace(*justify) != "" {
			return kernelCall(ctx, sock, worker.RPCApprovePath, worker.ApproveRequest{Effect: args[0], Justify: *justify}, out)
		}
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		who := actor(ctx, s)
		self := strings.TrimSpace(*justify) != ""
		if self && who.Kind != "agent" {
			return efkerr.New("USAGE", "--justify is for agents approving their own effect; a human approves with --confirm <token> from `efk pending`")
		}
		if output {
			if self {
				return efkerr.New("APPROVAL_FROM_WORKER", args[0]+": an output is approved only by a human, never with --justify")
			}
			return approveOutput(e, s, who, strings.TrimPrefix(args[0], outputPrefix), approve.Input{Confirm: *confirm, Quote: *quote, Via: *via}, out)
		}
		return recordEffectApproval(ctx, e, s, reg, who, args[0], approve.Input{Confirm: *confirm, Quote: *quote, Via: *via}, *justify, self, out)
	}
}

// recordEffectApproval records the yes for the pending effect arg (`effect:<id>`) and prints the
// result: a human's proof, or an agent's self-approval proof when self.
func recordEffectApproval(ctx context.Context, e *cfgEnv, s store.Store, reg *effect.Registry, who eventlog.Actor, arg string, in approve.Input, justify string, self bool, out io.Writer) error {
	id := strings.TrimPrefix(arg, "effect:")
	blobs := e.blobs()
	// The applied baseline (never the file: an invalid working file must not block a yes)
	// decides which effects still need one.
	applied, _, err := config.Applied(ctx, s, blobs)
	if err != nil {
		return err
	}
	var seq uint64
	var proof eventlog.Approval
	err = s.Mutate(ctx, store.Meta{Actor: who}, func(tx *store.Tx) error {
		var item *pendingItem
		for _, it := range pendingItems(tx.Board, nil, applied, reg, blobs) {
			if it.ID == arg {
				item = &it
			}
		}
		if item == nil {
			return efkerr.New("EFFECT_UNKNOWN", "no effect awaiting approval: "+id)
		}
		var err error
		if self {
			proof, err = selfProof(tx.Board, blobs, reg, who, id, justify)
		} else {
			proof, err = approver.Approve(ctx, item.request(), in)
		}
		if err != nil {
			return err
		}
		ev, err := tx.Emit("effect_approved", eventlog.EffectData{EffectID: id, Approval: proof})
		seq = ev.Seq
		return err
	})
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"approved": arg, "seq": seq, "approved_via": proof.ApprovedVia})
}

// selfProof checks self-approval against the APPLIED baseline (never the file) and the run's
// earlier justifications, then builds the proof. Policy is not touched here (Execute re-checks
// it), except the floor: a yes the kind's floor demands is a human yes (recorded on the effect
// as requires_human, or required by the applied floor now, for effects proposed before it).
func selfProof(b board.Board, blobs eventlog.Blobs, reg *effect.Registry, who eventlog.Actor, id, justification string) (eventlog.Approval, error) {
	ef := b.Effects[id]
	k, ok := reg.Get(ef.Kind)
	if !ok {
		return eventlog.Approval{}, efkerr.New("EFFECT_UNKNOWN", "unknown effect kind "+ef.Kind)
	}
	humanOnly := efkerr.New("SELF_APPROVE_DISABLED", "a human must approve this effect (effects."+ef.Kind+".tier)")
	if ef.RequiresHuman {
		return eventlog.Approval{}, humanOnly
	}
	applied, err := config.AppliedAt(b.ConfigSHA256, blobs)
	if err != nil {
		return eventlog.Approval{}, err
	}
	params, err := blobs.Get(ef.ParamsSHA256)
	if err != nil {
		return eventlog.Approval{}, efkerr.New("SELF_APPROVE_DISABLED", "a human must approve "+id+": its params cannot be read: "+err.Error())
	}
	if policyFor(applied).Requirement(effect.ProposalFor(*ef, k, b, params)).HumanOnly {
		return eventlog.Approval{}, humanOnly
	}
	used := map[string]bool{}
	for oid, o := range b.Effects {
		if oid != id && o.ApprovedVia == "self" && o.ApprovedBy == who.ID {
			used[o.JustificationSHA256] = true
		}
	}
	var override config.TaskOverride
	if t, ok := b.Tasks[ef.TaskID]; ok {
		override = config.TaskOverride{Enabled: t.AutoApprove.Enabled, Ceiling: t.AutoApprove.Ceiling}
	}
	allowed, reason := config.SelfApproveDecision(applied, k.Name, k.Reversibility.String(), override)
	return approve.Self(approve.SelfInput{
		Allowed:       allowed,
		Reason:        reason,
		MinChars:      config.JustificationMinChars(applied),
		Justification: justification,
		RunID:         who.ID,
		Model:         workerModel(),
		Used:          used,
	})
}

// workerModel is the model the runtime says this worker runs (best effort, for audit).
func workerModel() string {
	for _, k := range []string{"EFK_ACTOR_MODEL", "EFK_MODEL"} {
		if v := os.Getenv(k); v != "" {
			return v
		}
	}
	return "unknown"
}

// Approvals implements `efk approvals --self`: every self-approval in the log, for audit.
func Approvals(args []string, out, errw io.Writer) error {
	e := &cfgEnv{}
	fs := flag.NewFlagSet("approvals", flag.ContinueOnError)
	fs.SetOutput(errw)
	e.flags(fs)
	selfOnly := fs.Bool("self", false, "list agent self-approvals (run, model, kind, justification)")
	if err := fs.Parse(args); err != nil || !*selfOnly || fs.NArg() > 0 {
		return efkerr.New("USAGE", "efk approvals --self [--dir D]")
	}
	kinds := map[string]string{}
	return eventlog.ReadFrom(context.Background(), filepath.Join(filepath.Clean(e.dir), "events.jsonl"), 0, "", 0, func(ev eventlog.Event, _ int64) error {
		var d eventlog.EffectData
		if json.Unmarshal(ev.Data, &d) != nil {
			return nil
		}
		if ev.Type == "effect_proposed" {
			kinds[d.EffectID] = d.Kind
		}
		if ev.Type != "effect_approved" || d.ApprovedVia != "self" {
			return nil
		}
		model := ""
		if parts := strings.SplitN(d.Actor, ":", 3); len(parts) == 3 {
			model = parts[2]
		}
		return writeJSON(out, map[string]any{"seq": ev.Seq, "effect": d.EffectID, "kind": kinds[d.EffectID],
			"run": ev.Actor.ID, "model": model, "justification": d.Justification, "justification_sha256": d.JustificationSHA256, "reason": d.SelfApproveReason})
	})
}

// Apply implements `efk apply`: validate the file, then record its safety config as the applied
// baseline after a human approval bound to exactly that safety config.
func Apply(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		e := &cfgEnv{reg: reg, strict: true}
		fs := flag.NewFlagSet("apply", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		confirm, quote := approvalFlags(fs)
		via := viaFlag(fs)
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk apply --confirm <token> [--quote \"<human words>\" | --via app]")
		}
		ctx := context.Background()
		file, err := config.Load(e.file(), e.opts())
		if err != nil {
			return err
		}
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		blobs := e.blobs()
		var res map[string]any
		err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
			applied, err := config.AppliedAt(tx.Board.ConfigSHA256, blobs)
			if err != nil {
				return err
			}
			n := len(config.Diff(file, applied))
			if n == 0 {
				res = map[string]any{"changes": 0, "config_sha256": tx.Board.ConfigSHA256}
				return nil
			}
			item := configItem(file, n)
			if *confirm == "" && *quote == "" {
				// Bare `efk apply` is a preview: say what would change and how to approve it.
				res = map[string]any{"applied": false, "changes": n, "what": item.What, "token": item.Token,
					"next": "efk config diff   # review, then: efk apply --confirm " + item.Token}
				return nil
			}
			proof, err := approver.Approve(ctx, item.request(), approve.Input{Confirm: *confirm, Quote: *quote, Via: *via})
			if err != nil {
				return err
			}
			sha, err := blobs.Put(item.content)
			if err != nil {
				return err
			}
			ev, err := tx.Emit("config_applied", eventlog.ConfigData{ConfigSHA256: sha, Changes: n, Approval: proof})
			res = map[string]any{"changes": n, "config_sha256": sha, "seq": ev.Seq}
			return err
		})
		if err != nil {
			return err
		}
		return writeJSON(out, res)
	}
}
