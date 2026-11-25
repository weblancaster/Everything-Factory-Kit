// Preview fixtures for the planning view (`#inbox?state=planreviewing|planwaiting|planrunning`, and the
// default plan slide) and the New Request planner progress (`nrsuccess`).
import type { PlanShow, TaskShow } from "@/actions";
import { PREVIEW_PLAN_SHOW } from "../overview.fixtures";
import { staticTaskLive } from "../task/useTaskLive";
import { staticPlanLive, type PlanLive } from "./usePlanLive";

const NOW = "2026-11-17T20:30:00Z";
const ev = (type: string, at: string, run_id?: string, verdict?: string) => ({ type, at, ...(run_id ? { run_id } : {}), ...(verdict ? { verdict } : {}) });
const PLANNER_LOG = [
  "● Reading docs/reference.md and internal/cli/factories.go",
  "● The desktop needs a JSON registry: split into the encoder (t100), the flag (t101) and review parsing (t102)",
  "● Writing plan.md (3 tasks, t101 depends on t100)",
].join("\n");

export const PREVIEW_PLANNER = (status: string): TaskShow => ({
  id: "ask-self.plan", stage: "PLAN", role: "planner", status, attempt: 1, last_error: "",
  runs: [{ run_id: "p-1", started_at: "2026-11-17T20:01:00Z", outcome: status === "claimed" ? "claimed" : "verified_pass", harness: "claude-code", model: "claude-opus-5.5" }],
  events: [ev("task_queued", "2026-11-17T20:00:00Z"), ev("claimed", "2026-11-17T20:01:00Z", "p-1"), ...(status === "claimed" ? [] : [ev("submitted", "2026-11-17T20:07:10Z", "p-1"), ev("verified_pass", "2026-11-17T20:07:30Z", "p-1")])],
});
const REVIEWER = (status: string): TaskShow => ({
  id: "self.plan-review", stage: "PLAN_REVIEW", role: "reviewer", status, attempt: 1, last_error: "",
  runs: [{ run_id: "v-1", started_at: "2026-11-17T20:09:00Z", outcome: status === "claimed" ? "claimed" : "verified_pass", harness: "codex", model: "gpt-5.5" }],
  events: [ev("task_queued", "2026-11-17T20:07:30Z"), ev("claimed", "2026-11-17T20:09:00Z", "v-1"), ...(status === "claimed" ? [] : [ev("submitted", "2026-11-17T20:14:00Z", "v-1"), ev("verified_pass", "2026-11-17T20:14:20Z", "v-1")])],
});
const added = [ev("plan_added", "2026-11-17T20:07:30Z")];
const reviewed = [...added, ev("plan_reviewed", "2026-11-17T20:14:20Z", undefined, "PASS")];
const plan = (over: Partial<PlanShow>): PlanShow => ({ ...PREVIEW_PLAN_SHOW, origin: "planner", ...over });

const STATES: Record<string, () => PlanLive> = {
  planreviewing: () => {
    const p = plan({ status: "draft", review: undefined, notes: undefined, tasks: {}, events: added });
    return { ...staticPlanLive("self", { status: "ready", data: p }, PREVIEW_PLANNER("verified_pass"), null, NOW), review: staticTaskLive(REVIEWER("claimed"), { "v-1": { run_id: "v-1", worker_log: "● Checking each task against the repo\n● t101: depends_on present; files overlap with t100 → dependency OK", result: null, truncated: false } }, [], NOW) };
  },
  planwaiting: () => staticPlanLive("self", { status: "ready", data: plan({ status: "reviewed", tasks: {}, events: reviewed }) }, PREVIEW_PLANNER("verified_pass"), REVIEWER("verified_pass"), NOW),
  planrunning: () =>
    staticPlanLive("self", { status: "ready", data: plan({ status: "approved", events: [...reviewed, ev("plan_approved", "2026-11-17T20:19:05Z")] }) }, PREVIEW_PLANNER("verified_pass"), REVIEWER("verified_pass"), NOW),
};

/** The plan slide's PlanLive for a preview state (plan `self`). */
export function previewPlanLive(state: string): PlanLive {
  return (STATES[state] ?? STATES.planrunning)();
}

export const PREVIEW_PLAN_STATES = Object.keys(STATES);

/** New Request after Send (`nrsuccess`): the planner drafting. */
export const previewPlannerLive = () => staticTaskLive(PREVIEW_PLANNER("claimed"), { "p-1": { run_id: "p-1", worker_log: PLANNER_LOG, result: null, truncated: false } }, [], "2026-11-17T20:05:20Z");
