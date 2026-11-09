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

export type BuilderStats = {
  attempts: number;
  pass: number;
  fail: number;
  first_pass: number;
  model: string | null;
};

export type FlowStats = {
  plans_released: number;
  touches: {
    gates: number;
    interventions: number;
    gates_per_plan: number | null;
    interventions_per_plan: number | null;
  };
  cycle_ms: DurationStats;
};

export type StatsOut = {
  sources: number;
  sources_missing: string[];
  events: number;
  by_event: Record<string, number>;
  by_error_code: Record<string, number>;
  tasks: { total: number; released: number; retried: number; blocked: number };
  by_harness: Record<string, HarnessStats>;
  by_builder: Record<string, BuilderStats>;
  first_pass_yield: number | null;
  flow: FlowStats;
};

const OUTCOME_EVENTS = new Set(["submitted", "RESULT_INVALID", "CLAIM_EXPIRED", "verified_pass", "verified_fail", "review_failed"]);
const INTERVENTION_EVENTS = new Set(["requeued", "reverify", "blocked_founder", "blocked", "plan_revised"]);

type TaskRollup = { lastStatus: string | null; retried: boolean };
type HarnessRollup = { outcomes: number; pass: number; fail: number; model: string | null; durations: number[] };
type BuilderRollup = { attempts: Set<string>; pass: number; fail: number; first_pass: number; model: string | null };

type FirstVerdict = { builder: string; pass: boolean };
type PlanTaskRollup = { lastStatus: string | null; releasedTs: number | null };
type PlanRollup = { approvedTs: number | null; tasks: Map<string, PlanTaskRollup>; gates: number; interventions: number };

const medianLowerMiddle = (vals: number[]): number | null => {
  if (vals.length === 0) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? null;
};

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function stats(sources: readonly StatsSource[], missing: readonly string[]): StatsOut {
  const byEvent: Record<string, number> = {};
  const byErrorCode: Record<string, number> = {};
  const tasks = new Map<string, TaskRollup>();
  const byHarness = new Map<string, HarnessRollup>();
  const byBuilder = new Map<string, BuilderRollup>();
  const submittedByAttempt = new Map<string, { builder: string }>();
  const firstVerdictAttempt1 = new Map<string, FirstVerdict>();
  const plans = new Map<string, PlanRollup>();
  let totalEvents = 0;

  const getBuilder = (name: string): BuilderRollup => {
    const existing = byBuilder.get(name);
    if (existing) return existing;
    const created = { attempts: new Set<string>(), pass: 0, fail: 0, first_pass: 0, model: null };
    byBuilder.set(name, created);
    return created;
  };

  for (const src of sources) {
    for (const e of src.events) {
      totalEvents += 1;
      byEvent[e.event] = (byEvent[e.event] ?? 0) + 1;
      if (e.error_code !== null) byErrorCode[e.error_code] = (byErrorCode[e.error_code] ?? 0) + 1;

      if (e.plan_id !== null && e.plan_id !== undefined) {
        const pk = `${src.path}\u0000${e.plan_id}`;
        const p = plans.get(pk) ?? { approvedTs: null, tasks: new Map<string, PlanTaskRollup>(), gates: 0, interventions: 0 };
        const ts = Date.parse(e.ts);

        if (e.event === "plan_approved" && (p.approvedTs === null || ts < p.approvedTs)) p.approvedTs = ts;

        const isGate = (((e.event === "plan_approved" || e.event === "released") && e.approved_via !== null && e.approved_via !== undefined)
          || e.actor?.kind === "human");
        if (isGate) p.gates += 1;

        if (INTERVENTION_EVENTS.has(e.event)) p.interventions += 1;

        if (e.task_id !== null) {
          const t = p.tasks.get(e.task_id) ?? { lastStatus: null, releasedTs: null };
          if (e.status !== null) t.lastStatus = e.status;
          if (e.event === "released") {
            t.lastStatus = "released";
            t.releasedTs = t.releasedTs === null ? ts : Math.max(t.releasedTs, ts);
          }
          p.tasks.set(e.task_id, t);
        }

        plans.set(pk, p);
      }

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

      if (e.event === "submitted" && e.task_id !== null && e.attempt !== null) {
        const attemptKey = `${src.path}\u0000${e.task_id}\u0000${e.attempt}`;
        const builderName = e.harness ?? "unknown";
        submittedByAttempt.set(attemptKey, { builder: builderName });
        const b = getBuilder(builderName);
        b.attempts.add(attemptKey);
        if (e.model !== null) b.model = e.model;
      }

      if (e.event === "verified_pass" || e.event === "verified_fail") {
        const builderName = e.task_id !== null && e.attempt !== null
          ? (submittedByAttempt.get(`${src.path}\u0000${e.task_id}\u0000${e.attempt}`)?.builder ?? "unknown")
          : "unknown";
        const b = getBuilder(builderName);
        if (e.event === "verified_pass") b.pass += 1;
        else b.fail += 1;

        if (e.task_id !== null && e.attempt === 1) {
          const taskKey = `${src.path}\u0000${e.task_id}`;
          if (!firstVerdictAttempt1.has(taskKey)) {
            firstVerdictAttempt1.set(taskKey, { builder: builderName, pass: e.event === "verified_pass" });
          }
        }
      }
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

  for (const v of firstVerdictAttempt1.values()) {
    if (!v.pass) continue;
    getBuilder(v.builder).first_pass += 1;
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

  const byBuilderOut: Record<string, BuilderStats> = {};
  let firstPassNumerator = 0;
  for (const [name, b] of byBuilder.entries()) {
    byBuilderOut[name] = {
      attempts: b.attempts.size,
      pass: b.pass,
      fail: b.fail,
      first_pass: b.first_pass,
      model: b.model,
    };
    firstPassNumerator += b.first_pass;
  }

  const firstPassDenominator = firstVerdictAttempt1.size;

  let plansReleased = 0;
  let gates = 0;
  let interventions = 0;
  const cycles: number[] = [];
  for (const p of plans.values()) {
    const planTasks = [...p.tasks.values()];
    if (planTasks.length === 0) continue;
    if (!planTasks.every((t) => t.lastStatus === "released")) continue;
    plansReleased += 1;
    gates += p.gates;
    interventions += p.interventions;
    if (p.approvedTs !== null) {
      const planReleasedTs = planTasks.reduce((maxTs, t) => (t.releasedTs === null ? maxTs : Math.max(maxTs, t.releasedTs)), -Infinity);
      if (planReleasedTs !== -Infinity) cycles.push(planReleasedTs - p.approvedTs);
    }
  }

  const flow: FlowStats = {
    plans_released: plansReleased,
    touches: {
      gates,
      interventions,
      gates_per_plan: plansReleased === 0 ? null : round2(gates / plansReleased),
      interventions_per_plan: plansReleased === 0 ? null : round2(interventions / plansReleased),
    },
    cycle_ms: {
      n: cycles.length,
      median: medianLowerMiddle(cycles),
      max: cycles.length > 0 ? Math.max(...cycles) : null,
    },
  };

  return {
    sources: sources.length,
    sources_missing: [...missing],
    events: totalEvents,
    by_event: byEvent,
    by_error_code: byErrorCode,
    tasks: { total: tasks.size, released, retried, blocked },
    by_harness: byHarnessOut,
    by_builder: byBuilderOut,
    first_pass_yield: firstPassDenominator === 0 ? null : round2(firstPassNumerator / firstPassDenominator),
    flow,
  };
}
