import { expect, test } from "bun:test";
import type { TaskShow } from "./actions";
import { taskLifecycle } from "./lifecycle";

const base = (over: Partial<TaskShow>): TaskShow => ({ id: "p.a", status: "queued", attempt: 0, last_error: "", runs: [], events: [{ type: "task_queued", at: "2026-11-17T20:00:00Z" }], ...over });
const r1 = { run_id: "r1", started_at: "2026-11-17T20:03:00Z", outcome: "claimed" };
const ev = (type: string, at: string, run_id = "r1") => ({ type, at, run_id });
const claimed = [{ type: "task_queued", at: "2026-11-17T20:00:00Z" }, ev("claimed", "2026-11-17T20:03:00Z")];
const submitted = [...claimed, ev("submitted", "2026-11-17T20:11:41Z")];
const rows = (t: TaskShow, now = "2026-11-17T20:13:00Z") => taskLifecycle(t, now).steps.map((s) => [s.key, s.status, s.title, s.detail]);

test("queued: waiting for a worker, the rest pending", () => {
  const l = taskLifecycle(base({}), "2026-11-17T20:03:00Z");
  expect(l.steps.map((s) => [s.status, s.title, s.detail])).toEqual([
    ["running", "Waiting for a worker", "for 3m 00s"],
    ["pending", "Build", ""],
    ["pending", "Verify", ""],
    ["pending", "Release", ""],
  ]);
  expect(l.steps[0].since).toBe("2026-11-17T20:00:00Z");
  expect([l.current, l.earlier, l.done]).toEqual([null, [], 0]);
});

test("building: queue wait, then a running build since the claim", () => {
  const t = base({ status: "claimed", attempt: 1, runs: [r1], events: claimed });
  expect(rows(t, "2026-11-17T20:07:30Z").slice(0, 3)).toEqual([
    ["queued", "done", "Picked up", "waited 3m 00s"],
    ["building", "running", "Building", "4m 30s"],
    ["verifying", "pending", "Verify", ""],
  ]);
  expect(taskLifecycle(t, "2026-11-17T20:07:30Z").steps[1].since).toBe("2026-11-17T20:03:00Z");
});

test("verifying: build duration from claim to submit; gates running since submit", () => {
  const t = base({ status: "submitted", attempt: 1, runs: [{ ...r1, outcome: "submitted" }], events: submitted });
  expect(rows(t).slice(1, 3)).toEqual([
    ["building", "done", "Built", "8m 41s"],
    ["verifying", "running", "Running gates", "1m 19s"],
  ]);
});

test("retry: a requeued attempt moves to earlier; the next attempt waits in the queue", () => {
  const t = base({
    status: "queued", attempt: 1,
    runs: [{ ...r1, outcome: "requeued", gate_codes: { lint: 1, test: 0 } }],
    events: [...submitted, ev("verified_fail", "2026-11-17T20:14:00Z"), ev("requeued", "2026-11-17T20:15:00Z")],
  });
  const l = taskLifecycle(t, "2026-11-17T20:16:00Z");
  expect(l.current).toBeNull();
  expect(l.earlier.map((a) => [a.n, a.run.run_id, a.text])).toEqual([[1, "r1", "Gates failed: lint"]]);
  expect([l.steps[0].title, l.steps[0].detail]).toEqual(["Waiting for a worker", "Attempt 2 · for 1m 00s"]);
});

test("verified_fail: verifying failed with the failing gates", () => {
  const t = base({ status: "verified_fail", runs: [{ ...r1, outcome: "verified_fail", gate_codes: { e2e: 2, lint: 1, test: 0 } }], events: [...submitted, ev("verified_fail", "2026-11-17T20:14:00Z")] });
  expect(rows(t)[2]).toEqual(["verifying", "error", "Gates failed", "e2e, lint"]);
});

test("passed: ready to release, waiting on you like the overview's release row", () => {
  const t = base({ status: "verified_pass", pr: 341, runs: [{ ...r1, outcome: "verified_pass" }], events: [...submitted, ev("verified_pass", "2026-11-17T20:14:41Z")] });
  expect(rows(t).slice(2)).toEqual([
    ["verifying", "done", "Gates passed", "3m 00s"],
    ["release", "human", "Ready to release", "PR #341"],
  ]);
});

test("released: every step done, with the PR and base", () => {
  const l = taskLifecycle(base({ status: "released", pr: 341, released_base: "main", released_at: "2026-11-17T20:20:00Z", runs: [{ ...r1, outcome: "verified_pass" }], events: submitted }), "2026-11-17T21:00:00Z");
  expect(l.done).toBe(4);
  expect([l.steps[3].title, l.steps[3].detail]).toEqual(["Released", "PR #341 · into main"]);
});

test("stopped tasks stop at the right stage with the reason", () => {
  const conflict = base({ status: "blocked_human", last_error: "PR_CONFLICT", runs: [{ ...r1, outcome: "verified_pass" }], events: submitted });
  expect(rows(conflict)[3]).toEqual(["release", "human", "Release needs you", "PR_CONFLICT"]);
  const red = base({ status: "blocked", last_error: "BASELINE_RED", runs: [{ ...r1, outcome: "blocked", error_code: "BASELINE_RED" }], events: submitted });
  expect(rows(red).slice(1, 3)).toEqual([["building", "done", "Built", "8m 41s"], ["verifying", "error", "Gates failed", "BASELINE_RED"]]);
  const noResult = base({ status: "blocked", last_error: "NO_RESULT", runs: [{ ...r1, outcome: "blocked", error_code: "NO_RESULT" }], events: claimed });
  expect(rows(noResult)[1]).toEqual(["building", "error", "Build failed", "NO_RESULT"]);
  const cancelled = base({ status: "cancelled", runs: [r1], events: claimed });
  expect(rows(cancelled)[1].slice(0, 3)).toEqual(["building", "error", "Cancelled"]);
});

test("older efk (no events): stages still follow status; durations are empty", () => {
  const t: TaskShow = { id: "p.a", status: "submitted", attempt: 1, last_error: "", runs: [{ ...r1, outcome: "submitted" }] };
  expect(rows(t).slice(0, 3)).toEqual([
    ["queued", "done", "Picked up", ""],
    ["building", "done", "Built", ""],
    ["verifying", "running", "Running gates", ""],
  ]);
});

test("planner and review tasks have three steps and their own words", () => {
  const plan = taskLifecycle(base({ id: "ask-x.plan", stage: "PLAN", status: "verified_pass", runs: [{ ...r1, outcome: "verified_pass" }], events: submitted }), "2026-11-17T20:20:00Z");
  expect(plan.kind).toBe("plan");
  expect(plan.steps.map((s) => [s.status, s.title])).toEqual([["done", "Picked up"], ["done", "Drafted the plan"], ["done", "Draft accepted"]]);
  const review = taskLifecycle(base({ id: "x.plan-review", status: "claimed", runs: [r1], events: claimed }), "2026-11-17T20:04:00Z");
  expect(review.steps.map((s) => s.title)).toEqual(["Picked up", "Reviewing the plan", "Record the review"]);
});

test("queued behind an unreleased dependency of the same plan: waiting on it", () => {
  const plan = { id: "self", title: "", status: "approved", tasks: { t100: "submitted", t101: "queued" }, task_list: [{ id: "t100" }, { id: "t101", depends_on: ["self.t100", "other.t9"] }] };
  const t = base({ id: "self.t101", plan });
  expect(rows(t)[0]).toEqual(["queued", "running", "Waiting on dependencies", "self.t100"]);
  const released = base({ id: "self.t101", plan: { ...plan, tasks: { ...plan.tasks, t100: "released" } } });
  expect(rows(released, "2026-11-17T20:03:00Z")[0]).toEqual(["queued", "running", "Waiting for a worker", "for 3m 00s"]);
});
