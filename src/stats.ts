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

export type RoleCostStats = { usd: number | null; runs: number; input_tokens: number; output_tokens: number };
export type ModelCostStats = { usd: number | null; runs: number; pass_rate: number | null };
export type CostStats = {
  runs_total: number;
  runs_with_usage: number;
  input_tokens: number;
  output_tokens: number;
  total_usd: number | null;
  per_released: number | null;
  by_role: Record<string, RoleCostStats>;
  by_model: Record<string, ModelCostStats>;
};

export type ScorerStats = { sampled: number; flagged: number; rate: number | null };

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
  first_attempt_pass_rate: number | null;
  flow: FlowStats;
  cost: CostStats;
  scorers: Record<string, ScorerStats>;
};

const OUTCOME_EVENTS = new Set(["submitted", "RESULT_INVALID", "CLAIM_EXPIRED", "checkpoint_passed", "verified_pass", "verified_fail", "review_failed"]);
const INTERVENTION_EVENTS = new Set(["requeued", "reverify", "blocked_human", "blocked_founder", "blocked", "unblocked", "plan_revised"]);

type TaskRollup = { lastStatus: string | null; retried: boolean };
type HarnessRollup = { outcomes: number; pass: number; fail: number; model: string | null; durations: number[] };
type BuilderRollup = { attempts: Set<string>; pass: number; fail: number; first_pass: number; model: string | null };

type FirstVerdict = { builder: string; pass: boolean };
type CostRollup = { runs_total: number; runs_with_usage: number; input_tokens: number; output_tokens: number; total_usd: number; hasUsd: boolean };
type CostRoleRollup = { runs: number; input_tokens: number; output_tokens: number; usd: number; hasUsd: boolean };
type CostModelRollup = { runs: number; usd: number; hasUsd: boolean; pass: number; fail: number };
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
  const firstClaimedRunByTask = new Map<string, string>();
  const firstClaimAttemptByTask = new Map<string, number>();
  const taskWithVerdict = new Set<string>();
  const firstClaimEndedVerifiedPass = new Set<string>();
  const submittedByAttempt = new Map<string, { builder: string; model: string }>();
  const firstVerdictAttempt1 = new Map<string, FirstVerdict>();
  const plans = new Map<string, PlanRollup>();
  const costRollup: CostRollup = { runs_total: 0, runs_with_usage: 0, input_tokens: 0, output_tokens: 0, total_usd: 0, hasUsd: false };
  const costByRole = new Map<string, CostRoleRollup>();
  const costByModel = new Map<string, CostModelRollup>();
  const taskCostUsd = new Map<string, number>();
  const scorerRollup = new Map<string, { sampled: number; flagged: number }>();
  let totalEvents = 0;

  const getBuilder = (name: string): BuilderRollup => {
    const existing = byBuilder.get(name);
    if (existing) return existing;
    const created = { attempts: new Set<string>(), pass: 0, fail: 0, first_pass: 0, model: null };
    byBuilder.set(name, created);
    return created;
  };

  const getRoleCost = (name: string): CostRoleRollup => {
    const existing = costByRole.get(name);
    if (existing) return existing;
    const created = { runs: 0, input_tokens: 0, output_tokens: 0, usd: 0, hasUsd: false };
    costByRole.set(name, created);
    return created;
  };

  const getModelCost = (name: string): CostModelRollup => {
    const existing = costByModel.get(name);
    if (existing) return existing;
    const created = { runs: 0, usd: 0, hasUsd: false, pass: 0, fail: 0 };
    costByModel.set(name, created);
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

      if (e.event === "scored" && e.scorer_id !== null && e.scorer_id !== undefined) {
        const row = scorerRollup.get(e.scorer_id) ?? { sampled: 0, flagged: 0 };
        row.sampled += 1;
        if (e.flagged === true) row.flagged += 1;
        scorerRollup.set(e.scorer_id, row);
      }

      const isOutcome = OUTCOME_EVENTS.has(e.event);
      if (isOutcome) {
        costRollup.runs_total += 1;
        const roleName = (e.event === "checkpoint_passed" || e.event === "verified_pass" || e.event === "verified_fail" || e.event === "review_failed") ? "checker" : (e.role ?? "unknown");
        const modelName = e.model ?? "unknown";
        const roleCost = getRoleCost(roleName);
        const modelCost = getModelCost(modelName);
        roleCost.runs += 1;
        modelCost.runs += 1;

        const hasUsage = e.input_tokens !== undefined || e.output_tokens !== undefined || e.cost_usd !== undefined;
        if (hasUsage) {
          costRollup.runs_with_usage += 1;
          const inputTokens = e.input_tokens ?? 0;
          const outputTokens = e.output_tokens ?? 0;
          costRollup.input_tokens += inputTokens;
          costRollup.output_tokens += outputTokens;
          roleCost.input_tokens += inputTokens;
          roleCost.output_tokens += outputTokens;

          if (e.cost_usd !== null && e.cost_usd !== undefined) {
            costRollup.hasUsd = true;
            costRollup.total_usd += e.cost_usd;
            roleCost.hasUsd = true;
            roleCost.usd += e.cost_usd;
            modelCost.hasUsd = true;
            modelCost.usd += e.cost_usd;
            if (e.task_id !== null) {
              const taskKey = `${src.path}\u0000${e.task_id}`;
              taskCostUsd.set(taskKey, (taskCostUsd.get(taskKey) ?? 0) + e.cost_usd);
            }
          }
        }
      }

      if (e.event === "claimed" && e.task_id !== null) {
        const taskKey = `${src.path}\u0000${e.task_id}`;
        if (!firstClaimedRunByTask.has(taskKey)) {
          if (e.run_id !== null) firstClaimedRunByTask.set(taskKey, e.run_id);
          if (e.attempt !== null) firstClaimAttemptByTask.set(taskKey, e.attempt);
        }
      }

      if (e.event === "submitted" && e.task_id !== null && e.attempt !== null) {
        const attemptKey = `${src.path}\u0000${e.task_id}\u0000${e.attempt}`;
        const builderName = e.harness ?? "unknown";
        const builderModel = e.model ?? "unknown";
        submittedByAttempt.set(attemptKey, { builder: builderName, model: builderModel });
        const b = getBuilder(builderName);
        b.attempts.add(attemptKey);
        if (e.model !== null) b.model = e.model;
      }

      if (e.event === "verified_pass" || e.event === "verified_fail") {
        if (e.task_id !== null) {
          const taskKey = `${src.path}\u0000${e.task_id}`;
          taskWithVerdict.add(taskKey);
          const firstRun = firstClaimedRunByTask.get(taskKey);
          const firstAttempt = firstClaimAttemptByTask.get(taskKey);
          const matchesFirstClaim =
            firstRun !== undefined
              ? e.run_id === firstRun
              : (firstAttempt !== undefined ? e.attempt === firstAttempt : e.attempt === 1);
          if (matchesFirstClaim && e.event === "verified_pass") {
            firstClaimEndedVerifiedPass.add(taskKey);
          }
        }
        const submitted = e.task_id !== null && e.attempt !== null
          ? submittedByAttempt.get(`${src.path}\u0000${e.task_id}\u0000${e.attempt}`)
          : undefined;
        const builderName = submitted?.builder ?? "unknown";
        const b = getBuilder(builderName);
        if (e.event === "verified_pass") b.pass += 1;
        else b.fail += 1;

        const builderModel = submitted?.model ?? "unknown";
        const modelCost = getModelCost(builderModel);
        if (e.event === "verified_pass") modelCost.pass += 1;
        else modelCost.fail += 1;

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
    if (t.lastStatus === "blocked" || t.lastStatus === "blocked_founder" || t.lastStatus === "blocked_human") blocked += 1;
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

  const byRoleOut: Record<string, RoleCostStats> = {};
  for (const [role, row] of costByRole.entries()) {
    byRoleOut[role] = {
      usd: row.hasUsd ? round2(row.usd) : null,
      runs: row.runs,
      input_tokens: row.input_tokens,
      output_tokens: row.output_tokens,
    };
  }

  const byModelOut: Record<string, ModelCostStats> = {};
  for (const [model, row] of costByModel.entries()) {
    const denom = row.pass + row.fail;
    byModelOut[model] = {
      usd: row.hasUsd ? round2(row.usd) : null,
      runs: row.runs,
      pass_rate: denom === 0 ? null : round2(row.pass / denom),
    };
  }

  const releasedTaskKeys = [...tasks.entries()].filter(([, t]) => t.lastStatus === "released").map(([k]) => k);
  const releasedCostValues = releasedTaskKeys.map((k) => taskCostUsd.get(k)).filter((v): v is number => typeof v === "number");
  const releasedCostTotal = releasedCostValues.reduce((sum, v) => sum + v, 0);

  const cost: CostStats = {
    runs_total: costRollup.runs_total,
    runs_with_usage: costRollup.runs_with_usage,
    input_tokens: costRollup.input_tokens,
    output_tokens: costRollup.output_tokens,
    total_usd: costRollup.hasUsd ? round2(costRollup.total_usd) : null,
    per_released: released === 0 || releasedCostValues.length === 0 ? null : round2(releasedCostTotal / released),
    by_role: byRoleOut,
    by_model: byModelOut,
  };

  const scorers: Record<string, ScorerStats> = {};
  for (const [id, row] of scorerRollup.entries()) {
    scorers[id] = {
      sampled: row.sampled,
      flagged: row.flagged,
      rate: row.sampled === 0 ? null : round2(row.flagged / row.sampled),
    };
  }

  const firstAttemptPassDen = taskWithVerdict.size;
  const firstAttemptPassNum = firstClaimEndedVerifiedPass.size;

  if ((byEvent.checkpoint_passed ?? 0) > 0) {
    byEvent.checkpoint_pass = (byEvent.checkpoint_pass ?? 0) + (byEvent.checkpoint_passed ?? 0);
  }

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
    first_attempt_pass_rate: firstAttemptPassDen === 0 ? null : round2(firstAttemptPassNum / firstAttemptPassDen),
    flow,
    cost,
    scorers,
  };
}
