import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  FailureStreak,
  getOverview,
  isOverview,
  isStale,
  OFF_PATH_IDS,
  type Overview,
  overviewQueryOptions,
  POLL_MS,
  STAGE_IDS,
  toOverviewError,
} from "./overview";

// Real `efk overview --json` shape (v:1), trimmed.
const payload: Overview = {
  v: 1,
  generated_at: "2026-11-17T23:51:26Z",
  window_days: 7,
  stages: STAGE_IDS.map((id) => ({ id, count: 0, task_count: 0, items: [] })),
  off_path: OFF_PATH_IDS.map((id) => ({ id, count: 0, task_count: 0, items: [] })),
  metrics: {
    in_flight: 0,
    released_window: 0,
    released_total: 0,
    pass_rate: null,
    throughput_per_hour: 0,
    oldest_queued_s: null,
    series: { in_flight: [0], released: [0], pass_rate: [null], throughput: [0] },
    deltas: { in_flight: 0, released: 0, pass_rate: null, throughput: 0 },
    series_days: ["2026-11-17"],
  },
  recent: [],
  daemon: { installed: true, label: "x" },
  autonomy: { plans: [] },
};

test("isOverview accepts the daemon.running payload (true, false, null) and its absence", () => {
  for (const running of [true, false, null]) {
    expect(isOverview({ ...payload, daemon: { installed: true, label: "x", running } })).toBe(true);
  }
  expect(isOverview(payload)).toBe(true);
});

const tick = () => new Promise((r) => setTimeout(r, 0));

test("getOverview invokes the overview command with the factory id", async () => {
  const calls: [string, unknown][] = [];
  const out = await getOverview("f1", async (cmd, args) => {
    calls.push([cmd, args]);
    return payload;
  });
  expect(calls).toEqual([["overview", { id: "f1" }]]);
  expect(out.stages.map((s) => s.id)).toEqual([...STAGE_IDS]);
});

test("efkerr from Rust surfaces as typed OverviewError with error code", async () => {
  const err = await getOverview("f1", async () => {
    throw { code: "NOT_A_FACTORY", message: "no factory", remediation: "efk init" };
  }).catch((e) => e);
  expect(err).toEqual({ code: "NOT_A_FACTORY", message: "no factory", remediation: "efk init" });
});

test("non-object failures (efk missing, string errors) map to COMMAND_FAILED", () => {
  expect(toOverviewError("spawn failed")).toEqual({ code: "COMMAND_FAILED", message: "spawn failed" });
  expect(toOverviewError(new Error("boom"))).toEqual({ code: "COMMAND_FAILED", message: "boom" });
  expect(toOverviewError({ code: "NOT_INSTALLED", message: "EFK is not installed" }).code).toBe("NOT_INSTALLED");
});

test("malformed payload is rejected as PARSE_FAILED", async () => {
  expect(isOverview(payload)).toBe(true);
  expect(isOverview({ v: 2, stages: [], off_path: [], metrics: {}, recent: [] })).toBe(false);
  expect(isOverview(null)).toBe(false);
  expect(isOverview({ ...payload, autonomy: { plans: [] } })).toBe(true);
  expect(isOverview({ ...payload, autonomy: { plans: ["alpha", "zeta"] } })).toBe(true);
  // AC-9: the payload with the new activity field still parses.
  const withActivity: Overview = {
    ...payload,
    activity: [{ at: "2026-11-17T23:50:00Z", kind: "plan", type: "plan_approved", title: "p1", ref: "p1", detail: "" }],
  };
  expect(isOverview(withActivity)).toBe(true);
  expect(isOverview({ ...payload, activity: [] })).toBe(true);
  // AC-9 (S3): passed items with release evidence still parse.
  const withEvidence: Overview = {
    ...payload,
    stages: payload.stages.map((s) => ({
      ...s,
      items: [{ id: "t1", kind: "task", title: "t1", status: "verified_pass", since: null,
        evidence: { gates_passed: true, merges_clean: false, overlaps: ["t2"], base: "main", head_sha: "abc", checked_at: "2026-11-17T23:50:00Z" } }],
    })),
  };
  expect(isOverview(withEvidence)).toBe(true);
  const err = await getOverview("f1", async () => ({ v: 1 })).catch((e) => e);
  expect(err.code).toBe("PARSE_FAILED");
});

test("query options: 5 s poll, no background polling, no retry, keyed by id", () => {
  const o = overviewQueryOptions("f1");
  expect(POLL_MS).toBe(5000);
  expect(o.refetchInterval).toBe(5000);
  expect(o.refetchIntervalInBackground).toBe(false);
  expect(o.retry).toBe(0);
  expect(o.queryKey).toEqual(["overview", "f1"]);
  expect(overviewQueryOptions("").enabled).toBe(false);
});

test("stale only after 2 consecutive failures following a success", () => {
  expect(isStale(false, 5)).toBe(false);
  expect(isStale(true, 1)).toBe(false);
  expect(isStale(true, 2)).toBe(true);
  const s = new FailureStreak();
  s.fail();
  s.fail();
  s.ok();
  expect(s.count).toBe(0);
});

test("polling: slow command keeps one request in flight; streak counts consecutive failures", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const results: (() => unknown)[] = [
    () => payload,
    () => {
      throw { code: "COMMAND_FAILED", message: "x" };
    },
    () => {
      throw { code: "COMMAND_FAILED", message: "x" };
    },
    () => payload,
  ];
  let release: () => void = () => {};
  const call = async () => {
    calls++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise<void>((r) => (release = r));
    inFlight--;
    return results.shift()!();
  };
  const client = new QueryClient();
  const streak = new FailureStreak();
  const obs = new QueryObserver(client, { ...overviewQueryOptions("f1", streak, call), refetchInterval: false });
  const unsub = obs.subscribe(() => {});
  await tick();
  // A slow command: overlapping refetches dedupe onto the in-flight promise.
  void obs.refetch({ cancelRefetch: false });
  void obs.refetch({ cancelRefetch: false });
  await tick();
  expect(calls).toBe(1);
  release();
  await tick();
  expect(obs.getCurrentResult().data?.v).toBe(1);
  for (const want of [1, 2]) {
    const p = obs.refetch();
    await tick();
    release();
    await p;
    expect(streak.count).toBe(want);
  }
  expect(isStale(obs.getCurrentResult().data !== undefined, streak.count)).toBe(true);
  const p = obs.refetch();
  await tick();
  release();
  await p;
  expect(streak.count).toBe(0);
  expect(maxInFlight).toBe(1);
  unsub();
  client.clear();
});
