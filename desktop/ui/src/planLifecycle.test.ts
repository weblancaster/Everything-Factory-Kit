import { expect, test } from "bun:test";
import type { PlanShow, TaskShow } from "./actions";
import { planLifecycle, plannerTaskId, reviewTaskId } from "./planLifecycle";

const NOW = "2026-11-17T20:30:00Z";
const planner = (status: string, over: Partial<TaskShow> = {}): TaskShow => ({
  id: "ask-billing.plan", stage: "PLAN", status, attempt: 1, last_error: "",
  runs: status === "queued" ? [] : [{ run_id: "p1", started_at: "2026-11-17T20:02:00Z", outcome: status }],
  events: [{ type: "task_queued", at: "2026-11-17T20:00:00Z" }, ...(status === "queued" ? [] : [{ type: "claimed", at: "2026-11-17T20:02:00Z", run_id: "p1" }]), ...(status === "verified_pass" ? [{ type: "submitted", at: "2026-11-17T20:08:00Z", run_id: "p1" }, { type: "verified_pass", at: "2026-11-17T20:08:30Z", run_id: "p1" }] : [])],
  ...over,
});
const plan = (over: Partial<PlanShow> = {}): PlanShow => ({
  title: "Billing", status: "draft", origin: "planner",
  plan: { id: "billing", tasks: [{ id: "t1", description: "Meter usage\nmore" }, { id: "t2", description: "Invoice" }] },
  events: [{ type: "plan_added", at: "2026-11-17T20:08:30Z" }],
  ...over,
});
const rows = (p: Parameters<typeof planLifecycle>[0]) => planLifecycle(p).steps.map((s) => [s.key, s.status, s.title, s.detail]);

test("ids: the planner and reviewer tasks of a plan", () => {
  expect([plannerTaskId("billing"), reviewTaskId("billing")]).toEqual(["ask-billing.plan", "billing.plan-review"]);
});

test("drafting: the planner's own stage; nothing after it has started", () => {
  expect(rows({ plan: null, planner: planner("queued"), review: null, now: NOW })[0]).toEqual(["draft", "running", "Waiting for the planner", "for 30m 00s"]);
  expect(rows({ plan: null, planner: planner("claimed"), review: null, now: NOW })).toEqual([
    ["draft", "running", "Drafting the plan", "28m 00s"],
    ["review", "pending", "Review", ""],
    ["approval", "pending", "Your approval", ""],
    ["tasks", "pending", "Run the tasks", ""],
  ]);
});

test("reviewing, then waiting for you (with how long)", () => {
  const review: TaskShow = { id: "billing.plan-review", status: "claimed", attempt: 1, last_error: "", runs: [{ run_id: "v1", started_at: "2026-11-17T20:10:00Z", outcome: "claimed" }], events: [{ type: "task_queued", at: "2026-11-17T20:08:30Z" }, { type: "claimed", at: "2026-11-17T20:10:00Z", run_id: "v1" }] };
  expect(rows({ plan: plan(), planner: planner("verified_pass"), review, now: NOW }).slice(0, 2)).toEqual([
    ["draft", "done", "Drafted the plan", "6m 30s"],
    ["review", "running", "Reviewing", "20m 00s"],
  ]);
  const reviewed = plan({ status: "reviewed", review: { verdict: "PASS", blocker_count: 0, note_count: 2 }, events: [{ type: "plan_added", at: "2026-11-17T20:08:30Z" }, { type: "plan_reviewed", at: "2026-11-17T20:15:00Z", verdict: "PASS" }] });
  expect(rows({ plan: reviewed, planner: planner("verified_pass"), review: null, now: NOW }).slice(1)).toEqual([
    ["review", "done", "Review passed", "0 blockers · 2 notes"],
    ["approval", "human", "Waiting for your approval", "for 15m 00s"],
    ["tasks", "pending", "Run 2 tasks", ""],
  ]);
});

test("a blocking review needs you; a revision in flight is running", () => {
  const blocked = plan({ status: "reviewed", review: { verdict: "BLOCK", blocker_count: 2, note_count: 0 } });
  expect(rows({ plan: blocked, planner: null, review: null, now: NOW })[1]).toEqual(["review", "human", "Review blocked", "2 blockers"]);
  expect(rows({ plan: { ...blocked, revision: 1 }, planner: null, review: null, now: NOW, revising: true })[1]).toEqual(["review", "running", "Revising the plan", "revision 2"]);
});

test("approved: tasks run; the step tracks releases and who is stuck", () => {
  const approved = plan({
    status: "approved", autonomous: true, review: { verdict: "PASS", blocker_count: 0, note_count: 0 }, tasks: { t1: "released", t2: "claimed" },
    events: [{ type: "plan_reviewed", at: "2026-11-17T20:15:00Z", verdict: "PASS" }, { type: "plan_approved", at: "2026-11-17T20:21:00Z" }],
  });
  const l = planLifecycle({ plan: approved, planner: null, review: null, now: NOW });
  expect(l.steps.slice(2).map((s) => [s.status, s.title, s.detail])).toEqual([
    ["done", "Approved", "after 6m 00s · runs on its own"],
    ["running", "Running the tasks", "1 of 2 released"],
  ]);
  expect(l.tasks).toEqual([
    { id: "billing.t1", title: "Meter usage", status: "released", label: "Released", done: true },
    { id: "billing.t2", title: "Invoice", status: "claimed", label: "Building", done: false },
  ]);
  const stuck = planLifecycle({ plan: { ...approved, tasks: { t1: "released", t2: "blocked_human" } }, planner: null, review: null, now: NOW });
  expect(stuck.steps[3]).toEqual({ key: "tasks", status: "human", title: "1 task needs you", detail: "1 of 2 released" });
  const all = planLifecycle({ plan: { ...approved, tasks: { t1: "released", t2: "released" } }, planner: null, review: null, now: NOW });
  expect([all.steps[3].title, all.done]).toEqual(["All 2 tasks released", 4]);
});

test("a plan added by hand: no planner, no review, approved at once", () => {
  const added = plan({ status: "approved", origin: undefined, events: [{ type: "plan_added", at: "2026-11-17T20:00:00Z" }, { type: "plan_approved", at: "2026-11-17T20:00:00Z" }] });
  expect(rows({ plan: added, planner: null, review: null, now: NOW }).slice(0, 3)).toEqual([
    ["draft", "done", "Plan added", ""],
    ["review", "done", "No review", "added by you"],
    ["approval", "done", "Approved", "after 0s"],
  ]);
});
