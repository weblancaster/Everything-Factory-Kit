import type { Envelope } from "./events";

export type StatsSource = { path: string; events: Envelope[] };
export type DurationStats = { n: number; median: number | null; max: number | null };
export type HarnessStats = {
  outcomes: number;
  pass: number;
  fail: number;
  model: string | null;
  duration_ms: DurationStats;
};

export type StatsOut = {
  sources: number;
  sources_missing: string[];
  events: number;
  by_event: Record<string, number>;
  by_error_code: Record<string, number>;
  tasks: { total: number; released: number; retried: number; blocked: number };
  by_harness: Record<string, HarnessStats>;
};

const OUTCOME_EVENTS = new Set(["submitted", "RESULT_INVALID", "CLAIM_EXPIRED", "verified_pass", "verified_fail", "review_failed"]);

type TaskRollup = { lastStatus: string | null; retried: boolean };
type HarnessRollup = { outcomes: number; pass: number; fail: number; model: string | null; durations: number[] };

const medianLowerMiddle = (vals: number[]): number | null => {
  if (vals.length === 0) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? null;
};

export function stats(sources: readonly StatsSource[], missing: readonly string[]): StatsOut {
  const byEvent: Record<string, number> = {};
  const byErrorCode: Record<string, number> = {};
  const tasks = new Map<string, TaskRollup>();
  const byHarness = new Map<string, HarnessRollup>();
  let totalEvents = 0;

  for (const src of sources) {
    for (const e of src.events) {
      totalEvents += 1;
      byEvent[e.event] = (byEvent[e.event] ?? 0) + 1;
      if (e.error_code !== null) byErrorCode[e.error_code] = (byErrorCode[e.error_code] ?? 0) + 1;

      if (e.task_id !== null) {
        const k = `${src.path}\u0000${e.task_id}`;
        const t = tasks.get(k) ?? { lastStatus: null, retried: false };
        if (e.status !== null) t.lastStatus = e.status;
        if (e.attempt !== null && e.attempt > 1) t.retried = true;
        tasks.set(k, t);
      }

      const harness = e.harness ?? "unknown";
      const h = byHarness.get(harness) ?? { outcomes: 0, pass: 0, fail: 0, model: null, durations: [] };
      if (OUTCOME_EVENTS.has(e.event)) h.outcomes += 1;
      if (e.event === "verified_pass") h.pass += 1;
      if (e.event === "verified_fail") h.fail += 1;
      if (e.model !== null) h.model = e.model;
      if (e.duration_ms !== null) h.durations.push(e.duration_ms);
      byHarness.set(harness, h);
    }
  }

  let released = 0;
  let retried = 0;
  let blocked = 0;
  for (const t of tasks.values()) {
    if (t.lastStatus === "released") released += 1;
    if (t.retried) retried += 1;
    if (t.lastStatus === "blocked" || t.lastStatus === "blocked_founder") blocked += 1;
  }

  const byHarnessOut: Record<string, HarnessStats> = {};
  for (const [name, h] of byHarness.entries()) {
    byHarnessOut[name] = {
      outcomes: h.outcomes,
      pass: h.pass,
      fail: h.fail,
      model: h.model,
      duration_ms: {
        n: h.durations.length,
        median: medianLowerMiddle(h.durations),
        max: h.durations.length > 0 ? Math.max(...h.durations) : null,
      },
    };
  }

  return {
    sources: sources.length,
    sources_missing: [...missing],
    events: totalEvents,
    by_event: byEvent,
    by_error_code: byErrorCode,
    tasks: { total: tasks.size, released, retried, blocked },
    by_harness: byHarnessOut,
  };
}
