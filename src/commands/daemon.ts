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
import { planReview } from "./plan-review";
import { runLoop, type LoopRun } from "./run-loop";
import { release } from "./work";

export type DaemonTickError = {
  step: "plan_review" | "workers_produce" | "workers_verify" | "release";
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

type DaemonTickResult = {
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
    const rolesRaw = typeof raw.roles === "object" && raw.roles !== null && !Array.isArray(raw.roles) ? raw.roles as Record<string, unknown> : {};
    const roles: Record<string, DaemonRoleState> = {};
    for (const [roleId, roleState] of Object.entries(rolesRaw)) roles[roleId] = normalizeRoleState(roleState);
    const paused = raw.paused === "BUDGET_EXCEEDED" ? "BUDGET_EXCEEDED" : null;
    return {
      pid: raw.pid,
      started_at: raw.started_at,
      last_tick_at: typeof raw.last_tick_at === "string" ? raw.last_tick_at : "",
      ticks: typeof raw.ticks === "number" ? raw.ticks : 0,
      last_tick: {
        plan_reviews: typeof raw.last_tick?.plan_reviews === "number" ? raw.last_tick.plan_reviews : 0,
        runs: typeof raw.last_tick?.runs === "number" ? raw.last_tick.runs : 0,
        releases: typeof raw.last_tick?.releases === "number" ? raw.last_tick.releases : 0,
        errors: Array.isArray(raw.last_tick?.errors)
          ? raw.last_tick.errors.filter((e): e is DaemonTickError => {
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

function isFailedRun(outcome: LoopRun["outcome"]): boolean {
  return outcome === "worker_failed" || outcome === "timeout" || outcome === "invalid";
}

function nextBackoffSec(failures: number): number {
  return Math.min(60 * (2 ** Math.max(0, failures - 1)), 3600);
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
    last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
    roles: {},
    paused: null,
    budget_resume: { ...DEFAULT_BUDGET_RESUME },
  };
}

function resetRole(role: DaemonRoleState): DaemonRoleState {
  return { ...role, failures: 0, next_at: null, paused: null };
}

function workerEnv(): boolean {
  return Boolean(process.env.EFK_RUN_ID || process.env.EFK_CAPSULE_PATH);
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

export async function runDaemonTick(ctx: Ctx): Promise<DaemonTickResult> {
  const cfg = loadConfig(ctx);
  const now = ctx.now();
  const nowMs = now.getTime();
  const previous = readDaemonHeartbeat(ctx);
  const roleState: Record<string, DaemonRoleState> = {};
  for (const role of cfg.roles) {
    const prevRoles = previous?.roles ?? {};
    roleState[role.id] = prevRoles[role.id] ? normalizeRoleState(prevRoles[role.id]) : defaultRoleState();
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

  const applyRoleTickResult = (roleId: string, runs: LoopRun[]): void => {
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
  };

  if (!budgetPaused) {
    if (cfg.plan_review) {
      const board = replay(events);
      for (const [planId, planState] of Object.entries(board.plans)) {
        if (
          planState.latest_sha256
          && planState.reviewed_sha256 !== planState.latest_sha256
          && planState.review_verdict === null
        ) {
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

    const runRolePhase = async (
      step: "workers_produce" | "workers_verify",
      roles: typeof cfg.roles,
    ): Promise<void> => {
      const runnable = roles.filter((r) => {
        const s = roleState[r.id] ?? defaultRoleState();
        if (s.paused === "REPEATED_FAILURES") return false;
        if (!s.next_at) return true;
        const until = Date.parse(s.next_at);
        return Number.isNaN(until) || nowMs >= until;
      });

      const settled = await Promise.allSettled(
        runnable.map(async (r) => ({ roleId: r.id, runs: await runLoop(ctx, r.id, { once: true }) })),
      );

      for (const row of settled) {
        if (row.status === "fulfilled") {
          runsCount += row.value.runs.length;
          applyRoleTickResult(row.value.roleId, row.value.runs);
          continue;
        }
        const e = row.reason;
        const code = e instanceof EfkError ? e.code : "EXEC_FAILED";
        if (!(step === "workers_produce" && code === "MAX_ACTIVE_RUNS")) errors.push({ step, code });
      }
    };

    await runRolePhase(
      "workers_produce",
      cfg.roles.filter((r) => r.stage === "PRODUCE" && r.adapter && cfg.adapters[r.adapter]?.mode === "run"),
    );
    await runRolePhase(
      "workers_verify",
      cfg.roles.filter((r) => r.stage === "VERIFY" && r.adapter && cfg.adapters[r.adapter]?.mode === "run"),
    );
  }

  const boardAfter = replay(readEvents(ctx));
  for (const task of Object.values(boardAfter.tasks)) {
    if (task.status === "verified_pass" && (task.tier === "AUTO" || task.tier === "REVIEWED") && task.run_id) {
      try {
        await release(ctx, task.run_id);
        releasesCount += 1;
      } catch (e) {
        const code = e instanceof EfkError ? e.code : "EXEC_FAILED";
        errors.push({ step: "release", code });
      }
    }
  }

  return {
    last_tick: {
      plan_reviews: planReviewsCount,
      runs: runsCount,
      releases: releasesCount,
      errors,
    },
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

  const onSignal = () => {
    shutdownRequested = true;
    if (!activeTick) resolveShutdown?.();
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let ticks = 0;
  const startedAt = ctx.now().toISOString();

  try {
    for (;;) {
      activeTick = true;
      const tick = await runDaemonTick(ctx);
      ticks += 1;
      const lastTickAt = ctx.now().toISOString();

      const heartbeat: DaemonHeartbeat = {
        pid: process.pid,
        started_at: startedAt,
        last_tick_at: lastTickAt,
        ticks,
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
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    removeDaemonPid(ctx);
  }
}
