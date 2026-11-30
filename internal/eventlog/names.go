package eventlog

// Names are the only event types. Domain-neutral: packs never add event types;
// domain data rides in effect payloads.
var Names = []string{
	"intent_recorded", "factory_compiled", "factory_applied",
	"plan_added", "plan_revised", "plan_reviewed", "plan_approved", "plan_rejected", "plan_autonomy_revoked",
	"task_queued", "task_cancelled", "claimed", "submitted", "checkpoint_passed",
	"verified_pass", "verified_fail", "requeued", "blocked", "blocked_human", "unblocked",
	"claim_expired", "result_invalid", "tamper_detected", "run_usage", "task_auto_approve_set",
	"effect_proposed", "effect_denied", "effect_approved", "effect_executed", "effect_failed",
	"kit_suggested", "kit_installed", "kit_removed", "kit_declined",
	"candidate_proposed", "eval_recorded", "candidate_promoted", "candidate_rejected", "candidate_reverted",
	"lesson_recorded",
	"schedule_fired", "routine_added", "routine_edited", "routine_approved", "routine_paused", "routine_resumed",
	"loop_started", "loop_stopped", "killswitch_engaged", "killswitch_released",
	"conflict_rejected", "imported_v2",
	"config_applied", "config_reloaded", "config_reload_failed", "git_pinned",
	"harness_throttled",
}

// NonMutating events do not bump StateVersion.
var NonMutating = map[string]bool{"conflict_rejected": true, "eval_recorded": true, "imported_v2": true}

var known = func() map[string]bool {
	m := make(map[string]bool, len(Names))
	for _, n := range Names {
		m[n] = true
	}
	return m
}()

// IsKnown reports whether typ is a registered event name.
func IsKnown(typ string) bool { return known[typ] }
