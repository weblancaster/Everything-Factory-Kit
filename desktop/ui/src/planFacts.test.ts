import { expect, test } from "bun:test";
import type { PlanShow, TaskShow } from "./actions";
import { planFacts } from "./planFacts";
import { previewPlanLive } from "./screens/plan/plan.fixtures";

const ready = <T,>(l: { status: string; data?: T } | undefined): T | null => (l && l.status === "ready" ? (l.data as T) : null);
const rows = (state: string) => {
  const l = previewPlanLive(state);
  const p = ready<PlanShow>(l.plan)!;
  return planFacts(p, ready<TaskShow>(l.planner?.show), ready<TaskShow>(l.review?.show), l.now).map((g) => [g.title, g.rows.map((r) => [r.label, r.value])]);
};

test("running plan: plan, review, task states, planning work and the approval wait; no usage when none was reported", () => {
  expect(rows("planrunning")).toEqual([
    ["Plan", [["Status", "Approved"], ["Tier", "REVIEWED"], ["Revision", "2"], ["Written by", "Planner"], ["Release", "By you"]]],
    ["Review", [["Verdict", "PASS"], ["Blockers", "0"], ["Notes", "2"]]],
    ["Tasks", [["Released", "0 of 3"], ["Verifying", "1"], ["Needs you", "1"], ["Passed", "1"]]],
    ["Time", [["Working", "11m 50s"], ["Drafting", "6m 30s"], ["Reviewing", "5m 20s"], ["Waiting for approval", "4m 45s"]]],
  ]);
});

test("waiting plan: the approval wait runs to now; reviewing plan: review work runs to now, no verdict yet", () => {
  expect(rows("planwaiting")[3]).toEqual(["Time", [["Working", "11m 50s"], ["Drafting", "6m 30s"], ["Reviewing", "5m 20s"], ["Waiting for approval", "15m 40s"]]]);
  const r = rows("planreviewing");
  expect(r[1]).toEqual(["Review", [["Verdict", "Not reviewed yet"]]]);
  expect(r[2]).toEqual(["Tasks", [["Released", "0 of 3"], ["Not queued", "3"]]]);
  expect(r[3]).toEqual(["Time", [["Working", "27m 30s"], ["Drafting", "6m 30s"], ["Reviewing", "21m 00s"]]]);
});

test("hand-added plan with no tasks, autonomous, usage reported by the planner", () => {
  const p: PlanShow = { status: "approved", autonomous: true, plan: { id: "x", tasks: [] } };
  const planner: TaskShow = { id: "ask-x.plan", status: "verified_pass", attempt: 1, last_error: "", runs: [{ run_id: "p", started_at: "2026-11-17T20:00:00Z", outcome: "verified_pass", usage_source: "harness", input_tokens: 1200, output_tokens: 34, cost_usd: 0.5 }], events: [] };
  expect(planFacts(p, planner, null, "2026-11-17T21:00:00Z").map((g) => [g.title, g.rows.map((r) => [r.label, r.value])])).toEqual([
    ["Plan", [["Status", "Approved"], ["Release", "Automatic"]]],
    ["Review", [["Verdict", "No review"]]],
    ["Tasks", [["Tasks", "None"]]],
    ["Planning usage", [["Tokens", "1,200 in · 34 out"], ["Cost", "$0.50 est."]]],
  ]);
});

test("approval wait starts at the last revision when the plan was revised after its review; a rejected plan without a review has no review", () => {
  const p: PlanShow = { status: "approved", plan: { id: "x", tasks: [] }, events: [
    { type: "plan_added", at: "2026-11-17T20:00:00Z" }, { type: "plan_reviewed", at: "2026-11-17T20:10:00Z" }, { type: "plan_revised", at: "2026-11-17T22:00:00Z" }, { type: "plan_approved", at: "2026-11-17T22:05:00Z" },
  ] };
  expect(planFacts(p, null, null, "2026-11-18T00:00:00Z").find((g) => g.title === "Time")!.rows).toEqual([{ label: "Waiting for approval", value: "5m 00s" }]);
  const rejected: PlanShow = { status: "rejected", plan: { id: "x", tasks: [] } };
  expect(planFacts(rejected, null, null, "2026-11-18T00:00:00Z").find((g) => g.title === "Review")!.rows).toEqual([{ label: "Verdict", value: "No review" }]);
});
