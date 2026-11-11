import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EfkError } from "../errors";
import { fpath, type Ctx } from "../ctx";
import { loadConfig } from "../config";
import { pidAlive } from "../lock";
import { readEvents } from "../events";
import { replay } from "../replay";
import { planReview } from "./plan-review";
import { runLoop, type LoopRun } from "./run-loop";
import { runNotify } from "./notify";
import { release } from "./work";
import { getDaemonServiceStatus, type DaemonServiceOptions, type DaemonServiceStatus } from "./daemon-service";

export type DaemonTickError = {
  step: "plan_review" | "workers_produce" | "workers_verify" | "release" | "notify";
  code: string;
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
};

export type DaemonStatus = DaemonHeartbeat & {
  running: boolean;
  service: DaemonServiceStatus;
};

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
    return raw as DaemonHeartbeat;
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

export async function runDaemonTick(ctx: Ctx): Promise<DaemonHeartbeat["last_tick"]> {
  const cfg = loadConfig(ctx);
  let planReviewsCount = 0;
  let runsCount = 0;
  let releasesCount = 0;
  const errors: DaemonTickError[] = [];

  // Step a: Plan review
  // for each plan where plan_review is configured and the latest sha256 has no review
  // (board plans[].reviewed_sha256 != latest_sha256 and review_verdict null), call planReview(ctx, id)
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

  // Step b: Workers, in two sequential phases:
  // Phase 1: every PRODUCE role whose adapter has mode: run, via runLoop(ctx, role, {once: true}) concurrently
  const produceRoles = cfg.roles.filter(
    (r) => r.stage === "PRODUCE" && r.adapter && cfg.adapters[r.adapter]?.mode === "run",
  );
  const produceResults = await Promise.allSettled(
    produceRoles.map((r) => runLoop(ctx, r.id, { once: true })),
  );
  for (const res of produceResults) {
    if (res.status === "fulfilled") {
      runsCount += (res.value as LoopRun[]).length;
    } else {
      const e = res.reason;
      const code = e instanceof EfkError ? e.code : "EXEC_FAILED";
      if (code !== "MAX_ACTIVE_RUNS") {
        errors.push({ step: "workers_produce", code });
      }
    }
  }

  // Phase 2: THEN every VERIFY role with a run adapter the same way
  const verifyRoles = cfg.roles.filter(
    (r) => r.stage === "VERIFY" && r.adapter && cfg.adapters[r.adapter]?.mode === "run",
  );
  const verifyResults = await Promise.allSettled(
    verifyRoles.map((r) => runLoop(ctx, r.id, { once: true })),
  );
  for (const res of verifyResults) {
    if (res.status === "fulfilled") {
      runsCount += (res.value as LoopRun[]).length;
    } else {
      const e = res.reason;
      const code = e instanceof EfkError ? e.code : "EXEC_FAILED";
      errors.push({ step: "workers_verify", code });
    }
  }

  // Step c: Release: for each task in verified_pass with tier AUTO or REVIEWED, call release(ctx, run)
  // HUMAN/FOUNDER tiers are never released.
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

  // Step d: Notify: notify user about pending decisions or digests
  try {
    await runNotify(ctx);
  } catch (e) {
    const code = e instanceof EfkError ? e.code : "EXEC_FAILED";
    errors.push({ step: "notify", code });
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

  const onSignal = () => {
    shutdownRequested = true;
    if (!activeTick) {
      resolveShutdown?.();
    }
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let ticks = 0;
  const startedAt = ctx.now().toISOString();

  try {
    for (;;) {
      activeTick = true;
      const tickResult = await runDaemonTick(ctx);
      ticks += 1;
      const lastTickAt = ctx.now().toISOString();

      const heartbeat: DaemonHeartbeat = {
        pid: process.pid,
        started_at: startedAt,
        last_tick_at: lastTickAt,
        ticks,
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
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    removeDaemonPid(ctx);
  }
}
