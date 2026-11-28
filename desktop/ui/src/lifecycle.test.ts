import { expect, test } from "bun:test";
import type { TaskShow } from "./actions";
import { runWork, taskLifecycle, taskWork } from "./lifecycle";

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

// A passed task parked at release (PR conflict) a long time after its gates passed, then cancelled a day later.
const parked = (status: string, extra: { type: string; at: string; run_id: string }[] = []): TaskShow => base({
  status, attempt: 1, last_error: "PR_CONFLICT",
  runs: [{ run_id: "r1", started_at: "2026-11-17T20:00:30Z", outcome: "verified_pass" }],
  events: [{ type: "task_queued", at: "2026-11-17T20:00:00Z" }, ev("claimed", "2026-11-17T20:00:30Z"), ev("submitted", "2026-11-17T20:08:30Z"),
    ev("verified_pass", "2026-11-17T20:12:30Z"), ev("blocked_human", "2026-11-17T22:00:00Z"), ...extra],
});

test("gates step: a release park on the same run is waiting, not gate time", () => {
  expect(rows(parked("blocked_human"), "2026-11-17T23:00:00Z").slice(1, 3)).toEqual([
    ["building", "done", "Built", "8m 00s"],
    ["verifying", "done", "Gates passed", "4m 00s"],
  ]);
});

test("runWork: build ends at the submit, verify at the first verdict after it; open stages run to now", () => {
  const t = parked("cancelled", [ev("task_cancelled", "2026-11-18T20:00:00Z")]);
  expect(runWork(t, t.runs[0], "2026-11-19T00:00:00Z")).toEqual({ build: 480_000, verify: 240_000, submittedAt: "2026-11-17T20:08:30Z", verdictAt: "2026-11-17T20:12:30Z" });
  const building = base({ status: "claimed", attempt: 1, runs: [r1], events: claimed });
  expect(runWork(building, r1, "2026-11-17T20:07:30Z")).toEqual({ build: 270_000, verify: null, submittedAt: undefined, verdictAt: undefined });
  const verifying = base({ status: "submitted", attempt: 1, runs: [r1], events: submitted });
  expect(runWork(verifying, r1, "2026-11-17T20:13:00Z")).toEqual({ build: 521_000, verify: 79_000, submittedAt: "2026-11-17T20:11:41Z", verdictAt: undefined });
  // No submit: the run built until its verdict (here a claim expiry); nothing was verified.
  const expired = base({ status: "queued", attempt: 1, runs: [{ ...r1, outcome: "claim_expired" }], events: [...claimed, ev("claim_expired", "2026-11-17T20:33:00Z")] });
  expect(runWork(expired, expired.runs[0], "2026-11-17T21:00:00Z")).toEqual({ build: 1_800_000, verify: null, submittedAt: undefined, verdictAt: "2026-11-17T20:33:00Z" });
});

test("taskWork: sums every attempt; null when nothing is known", () => {
  const t = parked("cancelled", [ev("task_cancelled", "2026-11-18T20:00:00Z")]);
  expect(taskWork(t, "2026-11-19T00:00:00Z")).toEqual({ build: 480_000, verify: 240_000, total: 720_000 });
  expect(taskWork(base({}), "2026-11-17T20:03:00Z")).toEqual({ build: null, verify: null, total: null });
});

test("an attempt you unblocked reads as such, not as a raw event name", () => {
  const t = base({ status: "claimed", attempt: 2, runs: [{ ...r1, outcome: "unblocked" }, { run_id: "r2", started_at: "2026-11-17T20:20:00Z", outcome: "claimed" }], events: [...claimed, ev("unblocked", "2026-11-17T20:19:00Z"), ev("claimed", "2026-11-17T20:20:00Z", "r2")] });
  expect(taskLifecycle(t, "2026-11-17T20:21:00Z").earlier.map((a) => a.text)).toEqual(["Unblocked by you"]);
});

test("runWork: a NO_RESULT requeue ends the run; a later cancel with the stale run id is not build time", () => {
  const t = base({ status: "cancelled", attempt: 1, runs: [{ ...r1, started_at: "2026-11-17T20:00:00Z", outcome: "requeued" }], events: [
    { type: "task_queued", at: "2026-11-17T19:59:00Z" }, ev("claimed", "2026-11-17T20:00:00Z"), ev("requeued", "2026-11-17T20:30:00Z"), ev("task_cancelled", "2026-11-18T01:30:00Z"),
  ] });
  expect(taskWork(t, "2026-11-18T02:00:00Z")).toEqual({ build: 1_800_000, verify: null, total: 1_800_000 });
});

test("runWork: a claim expiry with no run id (store sweep) ends the run before the next claim", () => {
  const t = base({ status: "claimed", attempt: 2, runs: [{ ...r1, started_at: "2026-11-17T20:00:00Z", outcome: "claim_expired" }, { run_id: "r2", started_at: "2026-11-17T21:00:00Z", outcome: "claimed" }], events: [
    { type: "task_queued", at: "2026-11-17T19:59:00Z" }, ev("claimed", "2026-11-17T20:00:00Z"), { type: "claim_expired", at: "2026-11-17T20:40:00Z" }, ev("claimed", "2026-11-17T21:00:00Z", "r2"),
  ] });
  expect(taskWork(t, "2026-11-17T21:10:00Z")).toEqual({ build: 3_000_000, verify: null, total: 3_000_000 });
});

test("runWork: a run with no end event stops at the next claim; it does not take the next run's submit or verdict", () => {
  const t = base({ status: "verified_pass", attempt: 2, runs: [{ ...r1, outcome: "unblocked" }, { run_id: "r2", started_at: "2026-11-17T20:20:00Z", outcome: "verified_pass" }], events: [
    ...claimed, ev("unblocked", "2026-11-17T20:19:00Z"), ev("claimed", "2026-11-17T20:20:00Z", "r2"), ev("submitted", "2026-11-17T20:25:00Z", "r2"), ev("verified_pass", "2026-11-17T20:27:00Z", "r2"),
  ] });
  expect(runWork(t, t.runs[0], "2026-11-17T21:00:00Z")).toEqual({ build: null, verify: null, submittedAt: undefined, verdictAt: undefined });
  expect(taskWork(t, "2026-11-17T21:00:00Z")).toEqual({ build: 300_000, verify: 120_000, total: 420_000 });
});
