import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertConfirm, confirmToken, humanApprovalProof, humanChallenge, type ApprovalProof } from "../challenge";
import { fpath, type Ctx } from "../ctx";
import { loadConfig } from "../config";
import { EfkError } from "../errors";
import { readEvents } from "../events";
import { pidAlive } from "../lock";
import { replay } from "../replay";
import { spendInCurrentWindows } from "../usage";
import { getDaemonServiceStatus, type DaemonServiceOptions, type DaemonServiceStatus } from "./daemon-service";
import { planReview, countPlanReviewFailRounds } from "./plan-review";
import { runLoop, type LoopRun } from "./run-loop";
import { runNotify } from "./notify";
import { release } from "./work";

export type DaemonTickError = {
  step: "plan_review" | "workers_produce" | "workers_verify" | "release" | "notify";
  code: string;
};

export type RolePauseReason = "REPEATED_FAILURES";
export type DaemonPauseReason = "BUDGET_EXCEEDED";

export type DaemonRoleState = {
  failures: number;
  next_at: string | null;
  paused: RolePauseReason | null;
};

export type DaemonBudgetResume = {
  day_key: string | null;
  iso_week_key: string | null;
};

export type DaemonHeartbeat = {
  pid: number;
  started_at: string;
  last_tick_at: string;
  ticks: number;
  interval_sec?: number;
  in_flight?: {
    produce: number;
    verify: number;
  };
  last_tick: {
    plan_reviews: number;
    runs: number;
    releases: number;
    errors: DaemonTickError[];
  };
  roles?: Record<string, DaemonRoleState>;
  paused?: DaemonPauseReason | null;
  budget_resume?: DaemonBudgetResume;
};

export type DaemonStatus = DaemonHeartbeat & {
  running: boolean;
  service: DaemonServiceStatus;
};

type WorkerKind = "produce" | "verify";

type InFlightWorker = {
  kind: WorkerKind;
  roleId: string;
  promise: Promise<void>;
};

type SettledWorker = {
  kind: WorkerKind;
  roleId: string;
  runs?: LoopRun[];
  error?: unknown;
};

export type DaemonRuntime = {
  inFlight: Set<InFlightWorker>;
  settled: SettledWorker[];
  isShuttingDown: () => boolean;
};

type DaemonTickResult = DaemonHeartbeat["last_tick"] & {
  last_tick: DaemonHeartbeat["last_tick"];
  roles: Record<string, DaemonRoleState>;
  paused: DaemonPauseReason | null;
  budget_resume: DaemonBudgetResume;
};

const DEFAULT_BUDGET_RESUME: DaemonBudgetResume = { day_key: null, iso_week_key: null };

function defaultRoleState(): DaemonRoleState {
  return { failures: 0, next_at: null, paused: null };
}

function normalizeRoleState(raw: unknown): DaemonRoleState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return defaultRoleState();
  const r = raw as Record<string, unknown>;
  const failures = typeof r.failures === "number" && Number.isInteger(r.failures) && r.failures >= 0 ? r.failures : 0;
  const next_at = typeof r.next_at === "string" && !Number.isNaN(Date.parse(r.next_at)) ? r.next_at : null;
  const paused = r.paused === "REPEATED_FAILURES" ? "REPEATED_FAILURES" : null;
  return { failures, next_at, paused };
}

function normalizeBudgetResume(raw: unknown): DaemonBudgetResume {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ...DEFAULT_BUDGET_RESUME };
  const r = raw as Record<string, unknown>;
  return {
    day_key: typeof r.day_key === "string" && r.day_key.trim() !== "" ? r.day_key : null,
    iso_week_key: typeof r.iso_week_key === "string" && r.iso_week_key.trim() !== "" ? r.iso_week_key : null,
  };
}

function countInFlight(set: Set<InFlightWorker>): { produce: number; verify: number } {
  let produce = 0;
  let verify = 0;
  for (const w of set) {
    if (w.kind === "produce") produce += 1;
    else verify += 1;
  }
  return { produce, verify };
}

function createRuntime(): DaemonRuntime {
  return {
    inFlight: new Set(),
    settled: [],
    isShuttingDown: () => false,
  };
}

function startWorker(runtime: DaemonRuntime, ctx: Ctx, roleId: string, kind: WorkerKind): void {
  const worker: InFlightWorker = { kind, roleId, promise: Promise.resolve() };
  worker.promise = runLoop(ctx, roleId, { once: true })
    .then((runs) => {
      runtime.settled.push({ kind, roleId, runs });
    })
    .catch((error) => {
      runtime.settled.push({ kind, roleId, error });
    })
    .finally(() => {
      runtime.inFlight.delete(worker);
    });
  runtime.inFlight.add(worker);
}

function takeSettled(runtime: DaemonRuntime): SettledWorker[] {
  if (runtime.settled.length === 0) return [];
  return runtime.settled.splice(0, runtime.settled.length);
}

function isFailedRun(outcome: LoopRun["outcome"]): boolean {
  return outcome === "worker_failed" || outcome === "timeout" || outcome === "invalid";
}

function nextBackoffSec(failures: number): number {
  return Math.min(60 * (2 ** Math.max(0, failures - 1)), 3600);
}

function resetRole(role: DaemonRoleState): DaemonRoleState {
  return { ...role, failures: 0, next_at: null, paused: null };
}

function applyRoleTickResult(roleState: Record<string, DaemonRoleState>, roleId: string, runs: LoopRun[], nowMs: number): void {
  if (runs.length === 0) return;
  const current = roleState[roleId] ?? defaultRoleState();
  const hasFail = runs.some((r) => isFailedRun(r.outcome));
  if (hasFail) {
    const failures = current.failures + 1;
    if (failures >= 5) {
      roleState[roleId] = { failures, next_at: null, paused: "REPEATED_FAILURES" };
    } else {
      const waitSec = nextBackoffSec(failures);
      roleState[roleId] = { failures, next_at: new Date(nowMs + (waitSec * 1000)).toISOString(), paused: null };
    }
    return;
  }
  roleState[roleId] = resetRole(current);
}

function applySettled(
  settled: SettledWorker[],
  roleState: Record<string, DaemonRoleState>,
  errors: DaemonTickError[],
  nowMs: number,
): void {
  for (const done of settled) {
    const step = done.kind === "produce" ? "workers_produce" : "workers_verify";
    if (done.error !== undefined) {
      const code = done.error instanceof EfkError ? done.error.code : "EXEC_FAILED";
      if (!(step === "workers_produce" && code === "MAX_ACTIVE_RUNS")) {
        errors.push({ step, code });
      }
      continue;
    }
    if (done.runs) applyRoleTickResult(roleState, done.roleId, done.runs, nowMs);
    for (const r of done.runs ?? []) {
      if (!r.error_code || r.error_code === "BOARD_LOCKED") continue;
      errors.push({ step, code: r.error_code });
    }
  }
}

async function waitForInFlight(runtime: DaemonRuntime, timeoutMs?: number): Promise<void> {
  const pending = Array.from(runtime.inFlight).map((w) => w.promise);
  if (pending.length === 0) return;
  if (timeoutMs === undefined) {
    await Promise.allSettled(pending);
    return;
  }
  await Promise.race([
    Promise.allSettled(pending),
    new Promise<void>((resolve) => {
      setTimeout(resolve, timeoutMs);
    }),
  ]);
}

function pauseSnapshot(heartbeat: DaemonHeartbeat): string {
  const rolePaused = Object.entries(heartbeat.roles ?? {})
    .filter(([, row]) => row.paused !== null)
    .map(([id, row]) => ({ id, paused: row.paused }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const budgetPaused = heartbeat.paused ?? null;
  return JSON.stringify({ roles: rolePaused, paused: budgetPaused });
}

export function daemonPauseConfirm(heartbeat: DaemonHeartbeat): string {
  return confirmToken(pauseSnapshot(heartbeat));
}

function normalizeHeartbeat(ctx: Ctx): DaemonHeartbeat {
  const hb = readDaemonHeartbeat(ctx);
  if (hb) return hb;
  return {
    pid: process.pid,
    started_at: "",
    last_tick_at: "",
    ticks: 0,
    interval_sec: 30,
    in_flight: { produce: 0, verify: 0 },
    last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
    roles: {},
    paused: null,
    budget_resume: { ...DEFAULT_BUDGET_RESUME },
  };
}

function workerEnv(): boolean {
  return Boolean(process.env.EFK_RUN_ID || process.env.EFK_CAPSULE_PATH);
}

export function writeDaemonHeartbeat(ctx: Ctx, state: DaemonHeartbeat): void {
  const dir = fpath(ctx);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, "daemon.json");
  const tmp = join(dir, `daemon.json.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`);
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, target);
}

export function readDaemonHeartbeat(ctx: Ctx): DaemonHeartbeat | null {
  const p = fpath(ctx, "daemon.json");
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<DaemonHeartbeat> & { roles?: unknown; budget_resume?: unknown; paused?: unknown };
    if (typeof raw.pid !== "number" || typeof raw.started_at !== "string") return null;
    const inFlightRaw = raw.in_flight as Partial<DaemonHeartbeat["in_flight"]> | undefined;
    const inFlight = {
      produce: typeof inFlightRaw?.produce === "number" ? inFlightRaw.produce : 0,
      verify: typeof inFlightRaw?.verify === "number" ? inFlightRaw.verify : 0,
    };
    const rolesRaw = typeof raw.roles === "object" && raw.roles !== null && !Array.isArray(raw.roles) ? raw.roles as Record<string, unknown> : {};
    const roles: Record<string, DaemonRoleState> = {};
    for (const [roleId, row] of Object.entries(rolesRaw)) roles[roleId] = normalizeRoleState(row);
    const paused = raw.paused === "BUDGET_EXCEEDED" ? "BUDGET_EXCEEDED" : null;
    const lastTickRaw = raw.last_tick as Partial<DaemonHeartbeat["last_tick"]> | undefined;
    return {
      pid: raw.pid,
      started_at: raw.started_at,
      last_tick_at: typeof raw.last_tick_at === "string" ? raw.last_tick_at : "",
      ticks: typeof raw.ticks === "number" ? raw.ticks : 0,
      interval_sec: typeof raw.interval_sec === "number" && Number.isInteger(raw.interval_sec) && raw.interval_sec > 0 ? raw.interval_sec : 30,
      in_flight: inFlight,
      last_tick: {
        plan_reviews: typeof lastTickRaw?.plan_reviews === "number" ? lastTickRaw.plan_reviews : 0,
        runs: typeof lastTickRaw?.runs === "number" ? lastTickRaw.runs : 0,
        releases: typeof lastTickRaw?.releases === "number" ? lastTickRaw.releases : 0,
        errors: Array.isArray(lastTickRaw?.errors)
          ? lastTickRaw.errors.filter((e): e is DaemonTickError => {
            if (typeof e !== "object" || e === null || Array.isArray(e)) return false;
            const row = e as Record<string, unknown>;
            return typeof row.step === "string" && typeof row.code === "string";
          }).map((e) => ({ step: e.step as DaemonTickError["step"], code: e.code }))
          : [],
      },
      roles,
      paused,
      budget_resume: normalizeBudgetResume(raw.budget_resume),
    };
  } catch {
    return null;
  }
}

export function readDaemonPid(ctx: Ctx): number | null {
  const p = fpath(ctx, "daemon.pid");
  if (!existsSync(p)) return null;
  try {
    const pid = Number.parseInt(readFileSync(p, "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function removeDaemonPid(ctx: Ctx): void {
  try {
    const p = fpath(ctx, "daemon.pid");
    if (existsSync(p)) unlinkSync(p);
  } catch {
    /* noop */
  }
}

export function daemonStatus(ctx: Ctx, serviceOpts?: DaemonServiceOptions): DaemonStatus {
  const pid = readDaemonPid(ctx);
  const running = pid !== null && pidAlive(pid);
  const hb = readDaemonHeartbeat(ctx);
  const service = getDaemonServiceStatus(ctx, serviceOpts);
  if (hb) return { ...hb, running, service };
  return {
    pid: pid ?? 0,
    started_at: "",
    last_tick_at: "",
    ticks: 0,
    interval_sec: 30,
    in_flight: { produce: 0, verify: 0 },
    last_tick: {
      plan_reviews: 0,
      runs: 0,
      releases: 0,
      errors: [],
    },
    roles: {},
    paused: null,
    budget_resume: { ...DEFAULT_BUDGET_RESUME },
    running,
    service,
  };
}

export async function daemonResume(
  ctx: Ctx,
  target: string,
  opts: { byChat: boolean; quote?: string; confirm?: string } = { byChat: false },
): Promise<{ ok: true }> {
  if (workerEnv())
    throw new EfkError("APPROVAL_FROM_WORKER", "Daemon resume is refused from worker/check environments.", "Run this command from a human terminal/chat session.");

  const cfg = loadConfig(ctx);
  const heartbeat = normalizeHeartbeat(ctx);
  const what = `Daemon resume ${target}`;
  const expected = daemonPauseConfirm(heartbeat);

  let proof: ApprovalProof;
  if (opts.byChat) {
    proof = await humanApprovalProof(ctx, cfg, `Resume daemon target ${target}?`, opts);
    assertConfirm(opts, expected, what);
  } else {
    if (ctx.actor.kind === "agent")
      throw new EfkError("APPROVAL_REFUSED", "Daemon resume in tty mode is refused for agent actors.", "Run from a human session with `EFK_ACTOR=human:<you>` or use chat approval when enabled.");
    assertConfirm(opts, expected, what);
    const challenge_sha256 = await humanChallenge(ctx, `Resume daemon target ${target}?`);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  const next = normalizeHeartbeat(ctx);
  next.roles = next.roles ?? {};
  const spend = spendInCurrentWindows(readEvents(ctx), ctx.now());
  let touched = false;

  if (target === "all") {
    for (const [roleId, roleState] of Object.entries(next.roles)) {
      if (roleState.paused === null) continue;
      next.roles[roleId] = resetRole(roleState);
      touched = true;
    }
  } else if (target === "budget") {
    next.paused = null;
    next.budget_resume = {
      day_key: cfg.budgets.daily_usd !== undefined ? spend.day_key : null,
      iso_week_key: cfg.budgets.weekly_usd !== undefined ? spend.iso_week_key : null,
    };
    touched = true;
  } else {
    const role = cfg.roles.find((r) => r.id === target);
    if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${target}.`, "Use a configured role id, or `all` / `budget`.");
    const current = next.roles[target] ?? defaultRoleState();
    next.roles[target] = resetRole(current);
    touched = true;
  }

  if (!touched) return { ok: true };
  writeDaemonHeartbeat(ctx, next);
  void proof;
  return { ok: true };
}

function roleRunnable(state: DaemonRoleState, nowMs: number): boolean {
  if (state.paused === "REPEATED_FAILURES") return false;
  if (!state.next_at) return true;
  const until = Date.parse(state.next_at);
  return Number.isNaN(until) || nowMs >= until;
}

export async function runDaemonTick(
  ctx: Ctx,
  runtimeArg?: DaemonRuntime,
): Promise<DaemonTickResult> {
  const runtime = runtimeArg ?? createRuntime();
  const cfg = loadConfig(ctx);
  const now = ctx.now();
  const nowMs = now.getTime();

  const previous = readDaemonHeartbeat(ctx);
  const roleState: Record<string, DaemonRoleState> = {};
  for (const role of cfg.roles) {
    const prev = previous?.roles?.[role.id];
    roleState[role.id] = prev ? normalizeRoleState(prev) : defaultRoleState();
  }

  const events = readEvents(ctx);
  const spend = spendInCurrentWindows(events, now);
  const budgetResume = normalizeBudgetResume(previous?.budget_resume);
  if (budgetResume.day_key && budgetResume.day_key !== spend.day_key) budgetResume.day_key = null;
  if (budgetResume.iso_week_key && budgetResume.iso_week_key !== spend.iso_week_key) budgetResume.iso_week_key = null;

  const dailyExceeded = cfg.budgets.daily_usd !== undefined
    && spend.day_usd >= cfg.budgets.daily_usd
    && budgetResume.day_key !== spend.day_key;
  const weeklyExceeded = cfg.budgets.weekly_usd !== undefined
    && spend.week_usd >= cfg.budgets.weekly_usd
    && budgetResume.iso_week_key !== spend.iso_week_key;
  const budgetPaused: DaemonPauseReason | null = dailyExceeded || weeklyExceeded ? "BUDGET_EXCEEDED" : null;

  let planReviewsCount = 0;
  let runsCount = 0;
  let releasesCount = 0;
  const errors: DaemonTickError[] = [];

  applySettled(takeSettled(runtime), roleState, errors, nowMs);

  if (!budgetPaused) {
    if (cfg.plan_review) {
      const board = replay(events);
      for (const [planId, planState] of Object.entries(board.plans)) {
        if (
          planState.latest_sha256
          && planState.reviewed_sha256 !== planState.latest_sha256
          && planState.review_verdict === null
        ) {
          const maxRounds = cfg.plan_review?.max_rounds;
          if (typeof maxRounds === "number" && countPlanReviewFailRounds(ctx, planId) >= maxRounds) {
            continue;
          }
          try {
            await planReview(ctx, planId);
            planReviewsCount += 1;
          } catch (e) {
            const code = e instanceof EfkError ? e.code : "EXEC_FAILED";
            errors.push({ step: "plan_review", code });
          }
        }
      }
    }

    const produceRoles = cfg.roles.filter(
      (r) => r.stage === "PRODUCE" && r.adapter && cfg.adapters[r.adapter]?.mode === "run",
    ).filter((r) => roleRunnable(roleState[r.id] ?? defaultRoleState(), nowMs));
    const boardForProduce = replay(readEvents(ctx));
    const claimedCount = Object.values(boardForProduce.tasks).filter((t) => t.status === "claimed").length;
    const queuedByRole = new Map<string, number>();
    for (const role of produceRoles) {
      const queued = Object.values(boardForProduce.tasks).filter((t) => t.status === "queued" && t.role === role.id).length;
      if (queued > 0) queuedByRole.set(role.id, queued);
    }
    let produceStarting = 0;
    while (!runtime.isShuttingDown() && claimedCount + produceStarting < cfg.budgets.max_active_runs) {
      let nextRole: string | null = null;
      for (const role of produceRoles) {
        const remaining = queuedByRole.get(role.id) ?? 0;
        if (remaining > 0) {
          nextRole = role.id;
          queuedByRole.set(role.id, remaining - 1);
          break;
        }
      }
      if (!nextRole) break;
      startWorker(runtime, ctx, nextRole, "produce");
      produceStarting += 1;
      runsCount += 1;
    }

    const verifyRoles = cfg.roles.filter(
      (r) => r.stage === "VERIFY" && r.adapter && cfg.adapters[r.adapter]?.mode === "run",
    ).filter((r) => roleRunnable(roleState[r.id] ?? defaultRoleState(), nowMs));
    if (!runtime.isShuttingDown() && verifyRoles.length > 0) {
      const boardForVerify = replay(readEvents(ctx));
      const submittedWithoutLease = Object.values(boardForVerify.tasks)
        .filter((t) => t.status === "submitted")
        .filter((t) => {
          if (!t.review_lease_expires_at) return true;
          const leaseUntil = Date.parse(t.review_lease_expires_at);
          return Number.isNaN(leaseUntil) || leaseUntil <= nowMs;
        }).length;
      const liveVerifyWorkers = countInFlight(runtime.inFlight).verify;
      const slots = Math.max(0, cfg.budgets.max_active_runs - liveVerifyWorkers);
      const toStart = Math.min(submittedWithoutLease, slots);
      for (let i = 0; i < toStart; i += 1) {
        if (runtime.isShuttingDown()) break;
        const role = verifyRoles[i % verifyRoles.length];
        if (!role) break;
        startWorker(runtime, ctx, role.id, "verify");
        runsCount += 1;
      }
    }
  }

  const boardAfter = replay(readEvents(ctx));
  for (const task of Object.values(boardAfter.tasks)) {
    const plan = boardAfter.plans[task.plan_id];
    const autonomousEligible = plan?.autonomous === true && plan.approved_sha256 !== null && plan.approved_sha256 === plan.latest_sha256;
    if (task.status === "verified_pass" && (task.tier === "AUTO" || task.tier === "REVIEWED" || autonomousEligible) && task.run_id) {
      try {
        await release(ctx, task.run_id);
        releasesCount += 1;
      } catch (e) {
        const code = e instanceof EfkError ? e.code : "EXEC_FAILED";
        errors.push({ step: "release", code });
      }
    }
  }

  // Step d: Notify: notify user about pending decisions or digests
  try {
    await runNotify(ctx);
  } catch (e) {
    const code = e instanceof EfkError ? e.code : "EXEC_FAILED";
    errors.push({ step: "notify", code });
  }

  const last_tick = {
    plan_reviews: planReviewsCount,
    runs: runsCount,
    releases: releasesCount,
    errors,
  };

  return {
    ...last_tick,
    last_tick,
    roles: roleState,
    paused: budgetPaused,
    budget_resume: budgetResume,
  };
}

export async function daemon(ctx: Ctx, opts: { once?: boolean; interval?: number }): Promise<void> {
  if (opts.interval !== undefined && (!Number.isInteger(opts.interval) || opts.interval < 5)) {
    throw new EfkError("USAGE", "invalid --interval", "Pass an integer number of seconds (minimum 5).");
  }
  const intervalSec = opts.interval ?? 30;
  const cfg = loadConfig(ctx);

  const pidPath = fpath(ctx, "daemon.pid");
  const existingPid = readDaemonPid(ctx);
  if (existingPid !== null && pidAlive(existingPid)) {
    throw new EfkError("DAEMON_RUNNING", `Daemon is already running with pid ${existingPid}.`, "Wait for the active daemon to finish, or kill its pid and remove `.factory/daemon.pid`.");
  }

  mkdirSync(fpath(ctx), { recursive: true });
  writeFileSync(pidPath, `${process.pid}\n`);

  let shutdownRequested = false;
  let activeTick = false;
  let resolveShutdown: (() => void) | null = null;
  const shutdownPromise = new Promise<void>((r) => {
    resolveShutdown = r;
  });

  const runtime: DaemonRuntime = {
    inFlight: new Set(),
    settled: [],
    isShuttingDown: () => shutdownRequested,
  };

  const onSignal = () => {
    shutdownRequested = true;
    if (!activeTick) resolveShutdown?.();
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let ticks = 0;
  let lastTickAt = "";
  let lastTick: DaemonHeartbeat["last_tick"] = {
    plan_reviews: 0,
    runs: 0,
    releases: 0,
    errors: [],
  };
  let lastRoles: Record<string, DaemonRoleState> = {};
  let lastPaused: DaemonPauseReason | null = null;
  let lastBudgetResume: DaemonBudgetResume = { ...DEFAULT_BUDGET_RESUME };
  const startedAt = ctx.now().toISOString();

  try {
    for (;;) {
      activeTick = true;
      const tick = await runDaemonTick(ctx, runtime);
      ticks += 1;
      lastTickAt = ctx.now().toISOString();
      lastTick = tick.last_tick;
      lastRoles = tick.roles;
      lastPaused = tick.paused;
      lastBudgetResume = tick.budget_resume;

      const heartbeat: DaemonHeartbeat = {
        pid: process.pid,
        started_at: startedAt,
        last_tick_at: lastTickAt,
        ticks,
        interval_sec: intervalSec,
        in_flight: countInFlight(runtime.inFlight),
        last_tick: tick.last_tick,
        roles: tick.roles,
        paused: tick.paused,
        budget_resume: tick.budget_resume,
      };
      writeDaemonHeartbeat(ctx, heartbeat);
      activeTick = false;

      if (opts.once || shutdownRequested) break;

      let timer: ReturnType<typeof setTimeout> | null = null;
      const sleepPromise = new Promise<void>((r) => {
        timer = setTimeout(r, intervalSec * 1000);
      });
      await Promise.race([sleepPromise, shutdownPromise]);
      if (timer) clearTimeout(timer);

      if (shutdownRequested) break;
    }

    if (opts.once) {
      await waitForInFlight(runtime);
    } else if (shutdownRequested) {
      await waitForInFlight(runtime, cfg.budgets.wall_sec * 1000);
    }

    const settled = takeSettled(runtime);
    if (settled.length > 0) {
      const extraErrors: DaemonTickError[] = [];
      const nowMs = ctx.now().getTime();
      applySettled(settled, lastRoles, extraErrors, nowMs);
      if (extraErrors.length > 0) {
        lastTick = {
          ...lastTick,
          errors: [...lastTick.errors, ...extraErrors],
        };
      }
    }

    if (ticks > 0) {
      writeDaemonHeartbeat(ctx, {
        pid: process.pid,
        started_at: startedAt,
        last_tick_at: lastTickAt,
        ticks,
        interval_sec: intervalSec,
        in_flight: countInFlight(runtime.inFlight),
        last_tick: lastTick,
        roles: lastRoles,
        paused: lastPaused,
        budget_resume: lastBudgetResume,
      });
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    removeDaemonPid(ctx);
  }
}
