import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EfkError } from "../errors";
import { fpath, type Ctx } from "../ctx";
import { loadConfig } from "../config";
import { pidAlive } from "../lock";
import { readEvents } from "../events";
import { replay } from "../replay";
import { planReview } from "./plan-review";
import { runLoop } from "./run-loop";
import { release } from "./work";
import { getDaemonServiceStatus, type DaemonServiceOptions, type DaemonServiceStatus } from "./daemon-service";

export type DaemonTickError = {
  step: "plan_review" | "workers_produce" | "workers_verify" | "release";
  code: string;
};

export type DaemonHeartbeat = {
  pid: number;
  started_at: string;
  last_tick_at: string;
  ticks: number;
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
};

export type DaemonStatus = DaemonHeartbeat & {
  running: boolean;
  service: DaemonServiceStatus;
};

type WorkerKind = "produce" | "verify";

type InFlightWorker = {
  kind: WorkerKind;
  promise: Promise<void>;
};

type SettledWorker = {
  kind: WorkerKind;
  runs?: Array<{ error_code?: string }>;
  error?: unknown;
};

export type DaemonRuntime = {
  inFlight: Set<InFlightWorker>;
  settled: SettledWorker[];
  isShuttingDown: () => boolean;
};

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
  const worker: InFlightWorker = { kind, promise: Promise.resolve() };
  worker.promise = runLoop(ctx, roleId, { once: true })
    .then((runs) => {
      runtime.settled.push({ kind, runs: runs as Array<{ error_code?: string }> });
    })
    .catch((error) => {
      runtime.settled.push({ kind, error });
    })
    .finally(() => {
      runtime.inFlight.delete(worker);
    });
  runtime.inFlight.add(worker);
}

function drainSettledErrors(runtime: DaemonRuntime, errors: DaemonTickError[]): void {
  if (runtime.settled.length === 0) return;
  const settled = runtime.settled.splice(0, runtime.settled.length);
  for (const done of settled) {
    const step = done.kind === "produce" ? "workers_produce" : "workers_verify";
    if (done.error !== undefined) {
      const code = done.error instanceof EfkError ? done.error.code : "EXEC_FAILED";
      if (!(step === "workers_produce" && code === "MAX_ACTIVE_RUNS")) {
        errors.push({ step, code });
      }
      continue;
    }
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
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<DaemonHeartbeat>;
    if (typeof raw.pid !== "number" || typeof raw.started_at !== "string") return null;
    const inFlightRaw = raw.in_flight as Partial<DaemonHeartbeat["in_flight"]> | undefined;
    const inFlight = {
      produce: typeof inFlightRaw?.produce === "number" ? inFlightRaw.produce : 0,
      verify: typeof inFlightRaw?.verify === "number" ? inFlightRaw.verify : 0,
    };
    const lastTickRaw = raw.last_tick as Partial<DaemonHeartbeat["last_tick"]> | undefined;
    return {
      pid: raw.pid,
      started_at: raw.started_at,
      last_tick_at: typeof raw.last_tick_at === "string" ? raw.last_tick_at : "",
      ticks: typeof raw.ticks === "number" ? raw.ticks : 0,
      in_flight: inFlight,
      last_tick: {
        plan_reviews: typeof lastTickRaw?.plan_reviews === "number" ? lastTickRaw.plan_reviews : 0,
        runs: typeof lastTickRaw?.runs === "number" ? lastTickRaw.runs : 0,
        releases: typeof lastTickRaw?.releases === "number" ? lastTickRaw.releases : 0,
        errors: Array.isArray(lastTickRaw?.errors) ? (lastTickRaw?.errors as DaemonTickError[]) : [],
      },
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
  if (hb) {
    return { ...hb, running, service };
  }
  return {
    pid: pid ?? 0,
    started_at: "",
    last_tick_at: "",
    ticks: 0,
    in_flight: { produce: 0, verify: 0 },
    last_tick: {
      plan_reviews: 0,
      runs: 0,
      releases: 0,
      errors: [],
    },
    running,
    service,
  };
}

export async function runDaemonTick(
  ctx: Ctx,
  runtimeArg?: DaemonRuntime,
): Promise<DaemonHeartbeat["last_tick"]> {
  const runtime = runtimeArg ?? createRuntime();
  const cfg = loadConfig(ctx);
  let planReviewsCount = 0;
  let runsCount = 0;
  let releasesCount = 0;
  const errors: DaemonTickError[] = [];

  drainSettledErrors(runtime, errors);

  // Step a: Plan review
  if (cfg.plan_review) {
    const board = replay(readEvents(ctx));
    for (const [planId, planState] of Object.entries(board.plans)) {
      if (
        planState.latest_sha256 &&
        planState.reviewed_sha256 !== planState.latest_sha256 &&
        planState.review_verdict === null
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

  // Step b-1: PRODUCE workers.
  const produceRoles = cfg.roles.filter(
    (r) => r.stage === "PRODUCE" && r.adapter && cfg.adapters[r.adapter]?.mode === "run",
  );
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

  // Step b-2: VERIFY workers.
  const verifyRoles = cfg.roles.filter(
    (r) => r.stage === "VERIFY" && r.adapter && cfg.adapters[r.adapter]?.mode === "run",
  );
  if (!runtime.isShuttingDown() && verifyRoles.length > 0) {
    const boardForVerify = replay(readEvents(ctx));
    const nowMs = ctx.now().getTime();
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

  // Step c: Release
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
    plan_reviews: planReviewsCount,
    runs: runsCount,
    releases: releasesCount,
    errors,
  };
}

export async function daemon(ctx: Ctx, opts: { once?: boolean; interval?: number }): Promise<void> {
  if (opts.interval !== undefined && (!Number.isInteger(opts.interval) || opts.interval < 5)) {
    throw new EfkError("USAGE", "invalid --interval", "Pass an integer number of seconds (minimum 5).");
  }
  const intervalSec = opts.interval ?? 30;
  const cfg = loadConfig(ctx);

  // Single instance check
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
    if (!activeTick) {
      resolveShutdown?.();
    }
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
  const startedAt = ctx.now().toISOString();

  try {
    for (;;) {
      activeTick = true;
      const tickResult = await runDaemonTick(ctx, runtime);
      ticks += 1;
      lastTickAt = ctx.now().toISOString();
      lastTick = tickResult;

      const heartbeat: DaemonHeartbeat = {
        pid: process.pid,
        started_at: startedAt,
        last_tick_at: lastTickAt,
        ticks,
        in_flight: countInFlight(runtime.inFlight),
        last_tick: tickResult,
      };
      writeDaemonHeartbeat(ctx, heartbeat);
      activeTick = false;

      if (opts.once || shutdownRequested) {
        break;
      }

      // Wait intervalSec or until shutdown
      let timer: ReturnType<typeof setTimeout> | null = null;
      const sleepPromise = new Promise<void>((r) => {
        timer = setTimeout(r, intervalSec * 1000);
      });
      await Promise.race([sleepPromise, shutdownPromise]);
      if (timer) clearTimeout(timer);

      if (shutdownRequested) {
        break;
      }
    }

    if (opts.once) {
      await waitForInFlight(runtime);
    } else if (shutdownRequested) {
      await waitForInFlight(runtime, cfg.budgets.wall_sec * 1000);
    }

    const extraErrors: DaemonTickError[] = [];
    drainSettledErrors(runtime, extraErrors);
    if (extraErrors.length > 0) {
      lastTick = {
        ...lastTick,
        errors: [...lastTick.errors, ...extraErrors],
      };
    }

    if (ticks > 0) {
      writeDaemonHeartbeat(ctx, {
        pid: process.pid,
        started_at: startedAt,
        last_tick_at: lastTickAt,
        ticks,
        in_flight: countInFlight(runtime.inFlight),
        last_tick: lastTick,
      });
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    removeDaemonPid(ctx);
  }
}
