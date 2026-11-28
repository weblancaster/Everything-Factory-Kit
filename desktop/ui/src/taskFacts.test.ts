import { expect, test } from "bun:test";
import type { TaskRun, TaskShow } from "./actions";
import { taskFacts } from "./taskFacts";
import { previewTaskLive } from "./screens/task/task.fixtures";

const NOW = "2026-11-17T20:16:30Z";
const of = (state: string) => {
  const live = previewTaskLive(state)!;
  const t = (live.show as { status: "ready"; data: TaskShow }).data;
  const last = t.runs.at(-1);
  const log = last ? live.logs[last.run_id] : undefined;
  return taskFacts(t, log?.status === "ready" ? log.data : null, NOW);
};
const rows = (state: string) => of(state).map((g) => [g.title, g.rows.map((r) => [r.label, r.value])]);

test("queued: role, not started, queue time and zero attempts; no work time, usage or delivery", () => {
  expect(rows("taskqueued")).toEqual([
    ["Run", [["Role", "builder"], ["Model", "Not started"]]],
    ["Time", [["Queued", "16m 30s"], ["Attempts", "0"]]],
  ]);
});

test("retry: per-attempt models, summed tokens and cost, build time includes the running attempt", () => {
  expect(rows("taskretry")).toEqual([
    ["Run", [["Role", "builder"], ["Attempt 1", "claude-code · claude-sonnet-5.5"], ["Attempt 2", "claude-code · claude-sonnet-5.5"]]],
    ["Usage", [["Tokens", "1,836,866 in · 24,068 out"], ["Cost", "$3.68 est."], ["Tools", "Not recorded for claude-code"], ["Skills", "Not recorded for claude-code"]]],
    ["Time", [["Working", "22m 30s"], ["Building", "19m 30s"], ["Verifying", "3m 00s"], ["Queued", "15m 59s"], ["Attempts", "2"]]],
  ]);
});

test("passed: delivery from task show and the latest run's log", () => {
  expect(rows("taskpassed")).toEqual([
    ["Run", [["Role", "builder"], ["Attempt 1", "claude-code · claude-sonnet-5.5"]]],
    ["Usage", [["Tokens", "918,433 in · 12,034 out"], ["Cost", "$1.84 est."], ["Tools", "Not recorded for claude-code"], ["Skills", "Not recorded for claude-code"]]],
    ["Time", [["Working", "11m 41s"], ["Building", "8m 41s"], ["Verifying", "3m 00s"], ["Queued", "3m 00s"], ["Waiting for release", "1m 49s"], ["Attempts", "1"]]],
    ["Delivery", [["Branch", "efk/self.t101"], ["PR", "#341"], ["Verified", "9f2c41d0a7be"], ["Base", "main"], ["Changed files", "3"], ["Gates", "5 of 5 passed"]]],
  ]);
});

test("released (hermes): tools by count then name, skills in order, release wait ends at released_at", () => {
  const r = rows("taskreleased");
  expect(r[1]).toEqual(["Usage", [["Tokens", "918,433 in · 12,034 out"], ["Cost", "$1.84 est."], ["Tools", "terminal 13 · read_file 4 · patch 2 · skill_view 2"], ["Skills", "efk-repo-dev · ship-it"]]]);
  expect(r[2]).toEqual(["Time", [["Working", "11m 41s"], ["Building", "8m 41s"], ["Verifying", "3m 00s"], ["Queued", "3m 00s"], ["Waiting for release", "1m 21s"], ["Attempts", "1"]]]);
  expect(r[0]).toEqual(["Run", [["Role", "builder"], ["Attempt 1", "hermes · claude-sonnet-5.5"]]]);
});

const base: TaskShow = { id: "p.t1", status: "claimed", attempt: 1, last_error: "", runs: [], events: [{ type: "task_queued", at: "2026-11-17T20:00:00Z" }] };
const run = (over: Partial<TaskRun>): TaskRun => ({ run_id: "r1", started_at: "2026-11-17T20:01:00Z", outcome: "claimed", ...over });
const usage = (t: TaskShow) => Object.fromEntries(taskFacts(t, null, NOW).find((g) => g.title === "Usage")!.rows.map((r) => [r.label, r.value]));

test("usage suffixes: not reported, unpriced, tiny cost, many tools, partial, none used", () => {
  const two = { ...base, runs: [run({ run_id: "r1", usage_source: "harness", input_tokens: 10, output_tokens: 2, cost_usd: 0.004, harness: "hermes", activity_source: "hermes-session", tools: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 2 }, skills: [], activity_partial: true }), run({ run_id: "r2", usage_source: "none", harness: "codex" })] };
  expect(usage(two)).toEqual({
    Tokens: "10 in · 2 out · 1 run not reported",
    Cost: "<$0.01 est.",
    Tools: "g 2 · a 1 · b 1 · c 1 · d 1 · +2 more · 1 run not recorded · partial",
    Skills: "None used · 1 run not recorded · partial",
  });
  const unpriced = { ...base, runs: [run({ usage_source: "result", input_tokens: 1, output_tokens: 1, cost_usd: null }), run({ run_id: "r2", usage_source: "harness", input_tokens: 1, output_tokens: 1, cost_usd: 0 })] };
  expect(usage(unpriced).Cost).toBe("$0.00 est. · 1 run unpriced");
  const noneUsage = { ...base, runs: [run({})] };
  expect(usage(noneUsage)).toEqual({ Tokens: "Not reported", Cost: "Not reported", Tools: "Not recorded", Skills: "Not recorded" });
  const zeroTools = { ...base, runs: [run({ harness: "hermes", activity_source: "hermes-session" })] };
  expect(usage(zeroTools).Tools).toBe("None");
});

test("waits are not work: a release park and a cancel after the pass add nothing to Verifying, they are the release wait; no events, no time rows", () => {
  const c: TaskShow = { ...base, status: "cancelled", last_error: "PR_CONFLICT", runs: [run({ started_at: "2026-11-17T20:00:30Z", outcome: "verified_pass" })], events: [
    { type: "task_queued", at: "2026-11-17T20:00:00Z" }, { type: "claimed", at: "2026-11-17T20:00:30Z", run_id: "r1" }, { type: "submitted", at: "2026-11-17T20:08:30Z", run_id: "r1" },
    { type: "verified_pass", at: "2026-11-17T20:12:30Z", run_id: "r1" }, { type: "blocked_human", at: "2026-11-17T22:00:00Z", run_id: "r1" }, { type: "task_cancelled", at: "2026-11-18T20:00:00Z", run_id: "r1" },
  ] };
  expect(taskFacts(c, null, NOW).find((g) => g.title === "Time")!.rows).toEqual([
    { label: "Working", value: "12m 00s" }, { label: "Building", value: "8m 00s" }, { label: "Verifying", value: "4m 00s" }, { label: "Queued", value: "30s" }, { label: "Waiting for release", value: "23h 47m" }, { label: "Attempts", value: "1" },
  ]);
  const old = { ...base, events: undefined };
  expect(taskFacts(old, null, NOW).find((g) => g.title === "Time")!.rows).toEqual([{ label: "Attempts", value: "0" }]);
});

const timeOf = (t: TaskShow, now = NOW) => taskFacts(t, null, now).find((g) => g.title === "Time")!.rows.map((r) => [r.label, r.value]);
const passedRun = (over: Partial<TaskShow>): TaskShow => ({ ...base, status: "verified_pass", runs: [run({ started_at: "2026-11-17T20:00:30Z", outcome: "verified_pass", gate_codes: { test: 0 } })], events: [
  { type: "task_queued", at: "2026-11-17T20:00:00Z" }, { type: "claimed", at: "2026-11-17T20:00:30Z", run_id: "r1" }, { type: "submitted", at: "2026-11-17T20:08:30Z", run_id: "r1" }, { type: "verified_pass", at: "2026-11-17T20:12:30Z", run_id: "r1" },
], ...over });

test("release wait: a park at release counts to now; a cancel after the pass ends it; planner and review tasks have none", () => {
  const parked = passedRun({ status: "blocked_human", last_error: "PR_CONFLICT" });
  expect(timeOf(parked).find((r) => r[0] === "Waiting for release")).toEqual(["Waiting for release", "4m 00s"]);
  const cancelled = passedRun({ status: "cancelled", last_error: "PR_CONFLICT" });
  cancelled.events = [...cancelled.events!, { type: "blocked_human", at: "2026-11-17T22:00:00Z", run_id: "r1" }, { type: "task_cancelled", at: "2026-11-18T20:12:30Z", run_id: "r1" }];
  expect(timeOf(cancelled).find((r) => r[0] === "Waiting for release")).toEqual(["Waiting for release", "1d 00h"]);
  const review = passedRun({ id: "self.plan-review", stage: "PLAN_REVIEW" });
  expect(timeOf(review, "2026-11-20T20:12:30Z").map((r) => r[0])).toEqual(["Working", "Building", "Verifying", "Queued", "Attempts"]);
});
