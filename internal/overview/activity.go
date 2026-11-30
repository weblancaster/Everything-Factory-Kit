package overview

import (
	"encoding/json"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// Activity is one human-readable event in the overview feed. Kind groups it for UI filters:
// task, plan, effect, improve or factory.
type Activity struct {
	At     string `json:"at"`
	Kind   string `json:"kind"`
	Type   string `json:"type"`
	Title  string `json:"title"`
	Ref    string `json:"ref"`
	Detail string `json:"detail"`
	// PlanID is the event's plan, else its task's, else its effect's task's; omitted when none.
	PlanID string `json:"plan_id,omitempty"`
}

// activityData is the union of payload fields activityOf reads; unknown fields are ignored.
type activityData struct {
	PlanID        string   `json:"plan_id"`
	TaskID        string   `json:"task_id"`
	ErrorCode     string   `json:"error_code"`
	Message       string   `json:"message"`
	EffectID      string   `json:"effect_id"`
	Kind          string   `json:"kind"`
	Reason        string   `json:"reason"`
	ReviewVerdict string   `json:"review_verdict"`
	CandidateID   string   `json:"candidate_id"`
	TargetID      string   `json:"target_id"`
	ItemID        string   `json:"item_id"`
	Error         string   `json:"error"`
	Reasons       []string `json:"reasons"`
}

// planOf is d's plan id, else its task's board plan, else its effect's task's board plan.
func planOf(b board.Board, d activityData) string {
	if d.PlanID != "" {
		return d.PlanID
	}
	tid := d.TaskID
	if tid == "" {
		if ef := b.Effects[d.EffectID]; ef != nil {
			tid = ef.TaskID
		}
	}
	if t := b.Tasks[tid]; t != nil {
		return t.PlanID
	}
	return ""
}

func first(s ...string) string {
	for _, v := range s {
		if v != "" {
			return v
		}
	}
	return ""
}

// activityOf maps one event to a feed entry; ok=false for events the feed does not show
// (claims, checkpoints, lessons, evals, integrity noise, requeues, imports).
func activityOf(b board.Board, e eventlog.Event, title func(string) string) (Activity, bool) {
	var d activityData
	_ = json.Unmarshal(e.Data, &d)
	a := Activity{At: e.TS.UTC().Format(time.RFC3339), Type: e.Type}
	switch e.Type {
	case "task_queued", "task_cancelled", "submitted", "verified_pass", "verified_fail",
		"blocked", "blocked_human", "unblocked", "claim_expired":
		a.Kind, a.Ref, a.Detail = "task", d.TaskID, first(d.ErrorCode, d.Message)
		a.Title = title(d.TaskID)
	case "plan_added", "plan_revised", "plan_reviewed", "plan_approved", "plan_rejected", "plan_autonomy_revoked":
		a.Kind, a.Ref, a.Title, a.Detail = "plan", d.PlanID, d.PlanID, first(d.ReviewVerdict, d.Reason)
	case "effect_proposed", "effect_denied", "effect_approved", "effect_executed", "effect_failed":
		a.Kind, a.Ref, a.Title, a.Detail = "effect", d.EffectID, d.EffectID, d.Kind
		if len(d.Reasons) > 0 { // denied/failed carry why; proposed carries the kind
			a.Detail = d.Reasons[0]
		}
	case "candidate_proposed", "candidate_promoted", "candidate_rejected", "candidate_reverted", "kit_suggested":
		a.Kind, a.Ref = "improve", first(d.CandidateID, d.ItemID)
		a.Title, a.Detail = a.Ref, d.TargetID
	case "killswitch_engaged", "killswitch_released", "config_applied", "config_reloaded", "config_reload_failed", "git_pinned",
		"intent_recorded", "factory_compiled", "factory_applied", "kit_installed", "kit_removed", "kit_declined",
		"loop_started", "loop_stopped", "schedule_fired":
		a.Kind, a.Ref = "factory", d.ItemID
		a.Title, a.Detail = first(d.ItemID, e.Type), first(d.Reason, d.Error)
	default:
		return Activity{}, false
	}
	if a.Title == "" {
		a.Title = a.Ref
	}
	if a.Kind == "task" || a.Kind == "plan" || a.Kind == "effect" {
		a.PlanID = planOf(b, d)
	}
	return a, true
}

// activity returns up to MaxRecent entries at or below head, newest first.
func activity(b board.Board, evs []eventlog.Event, title func(string) string) []Activity {
	out := []Activity{}
	for i := len(evs) - 1; i >= 0 && len(out) < MaxRecent; i-- {
		if evs[i].Seq > b.HeadSeq {
			continue
		}
		if a, ok := activityOf(b, evs[i], title); ok {
			out = append(out, a)
		}
	}
	return out
}
