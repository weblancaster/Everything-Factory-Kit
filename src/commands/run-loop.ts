import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { EfkError } from "../errors";
import { fpath, type Ctx } from "../ctx";
import { loadConfig } from "../config";
import { filterEnv, interpolate, runWorker } from "../spawn";
import { expireAttempt, next, reviewFailed, submit, verify } from "./work";
import { artifactsDir, runDir } from "../state";
import { replay } from "../replay";
import { readEvents } from "../events";
import { scrubValue } from "../scrub";
import { usageFromPiLog } from "../usage";

export type ReviewFailureReason = "timeout" | "exit_nonzero" | "review_missing" | "review_not_json" | "criteria_not_array";
export type LoopRun = {
  run_id: string;
  outcome: "submitted" | "verified" | "review_failed" | "blocked" | "timeout" | "worker_failed" | "invalid";
  exit_code: number | null;
  error_code?: string;
  reason?: ReviewFailureReason;
};

/**
 * Headless worker loop for one PRODUCE role: claim -> spawn adapter worker -> submit, until the queue is empty.
 * The worker sees ONLY roles[].env_allow plus EFK_RUN_ID/EFK_RUN_DIR/EFK_SESSION and adapter identity env
 * (EFK_ACTOR, EFK_HARNESS, and EFK_MODEL when the adapter sets one); the parent env is never forwarded.
 * Pull mode (no run adapter) is refused: there is nothing to spawn.
 */
class RunLoopAborted extends Error {}

function currentQueuedRunId(ctx: Ctx, roleId: string): string | null {
  const queued = Object.values(replay(readEvents(ctx)).tasks)
    .filter((t) => t.status === "queued" && t.role === roleId)
    .sort((a, b) => a.queued_seq - b.queued_seq)[0];
  return queued ? `${queued.task_id}-a${queued.attempt + 1}` : null;
}

async function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RunLoopAborted());
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function withBoardLockRetry<T>(fn: () => T, signal?: AbortSignal): Promise<T> {
  const deadline = Date.now() + 30_000;
  let delay = 100;
  for (;;) {
    if (signal?.aborted) throw new RunLoopAborted();
    try {
      return fn();
    } catch (e) {
      if (!(e instanceof EfkError) || e.code !== "BOARD_LOCKED") throw e;
      if (Date.now() >= deadline) throw e;
      await waitMs(delay, signal);
      delay = Math.min(delay * 2, 2000);
    }
  }
}

export async function runLoop(ctx: Ctx, roleId: string, opts: { once?: boolean; parallel?: number } = {}): Promise<LoopRun[]> {
  const cfg = loadConfig(ctx);
  const role = cfg.roles.find((r) => r.id === roleId);
  if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "See .factory/efk.yaml.");
  if (role.stage !== "PRODUCE" && role.stage !== "VERIFY") throw new EfkError("ROLE_NOT_PULLABLE", `${roleId} is a ${role.stage} role.`, "run-loop drives PRODUCE and VERIFY roles only.");
  const adapter = role.adapter ? cfg.adapters[role.adapter] : undefined;
  if (!adapter || adapter.mode !== "run" || !adapter.worker_cmd)
    throw new EfkError("ROLE_NOT_RUNNABLE", `Role ${roleId} has no adapter with mode: run.`, "Set roles[].adapter to an adapter with a worker_cmd, or work this role in pull mode with `efk next`.");
  const workerCmd = adapter.worker_cmd;

  const parallel = opts.parallel ?? 1;
  const results: LoopRun[] = [];
  const stop = new AbortController();
  const activeWorkers = new Set<string>();
  let busySlots = 0;
  let claimGate: Promise<void> = Promise.resolve();

  const withClaimLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = claimGate;
    let release!: () => void;
    claimGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const handleSignal = () => stop.abort();
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const claimOne = async (slot: number): Promise<{ task: string | null; run_id?: string; capsule?: string } | null> => {
    try {
      return await withClaimLock(async () => {
        for (;;) {
          if (stop.signal.aborted) return null;
          const session = currentQueuedRunId(ctx, roleId) ?? "run-loop";
          const claimCtx = {
            ...ctx,
            harness: role.adapter ?? null,
            model: adapter.model ?? null,
            actor: { kind: "agent" as const, id: role.adapter ?? "unknown", session },
            opId: `${ctx.opId || "run-loop"}-claim-${slot}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
          };
          try {
            const claimed = await withBoardLockRetry(() => next(claimCtx, roleId) as { task: string | null; run_id?: string; capsule?: string }, stop.signal);
            if (claimed.task && claimed.run_id && claimed.capsule) busySlots += 1;
            return claimed;
          } catch (e) {
            if (e instanceof RunLoopAborted) return null;
            if (!(e instanceof EfkError) || e.code !== "MAX_ACTIVE_RUNS") throw e;
            if (busySlots === 0) throw e;
            await waitMs(1000, stop.signal);
          }
        }
      });
    } catch (e) {
      if (e instanceof RunLoopAborted) return null;
      throw e;
    }
  };

  const runSlot = async (slot: number): Promise<void> => {
    let handled = 0;
    for (;;) {
      if (stop.signal.aborted) return;
      if (opts.once && handled >= 1) return;

      const n = await claimOne(slot);
      if (!n?.task || !n.run_id || !n.capsule) return;
      handled += 1;
      const runId = n.run_id as string;
      const capsule = n.capsule as string;

      try {
      const runCtx = {
        ...ctx,
        harness: role.adapter ?? null,
        model: adapter.model ?? null,
        actor: { kind: "agent" as const, id: role.adapter ?? "unknown", session: runId },
        opId: `${ctx.opId || "run-loop"}-run-${slot}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      };

      const dir = runDir(ctx, runId);
      const cmd = interpolate(workerCmd, {
        capsule_path: join(ctx.root, capsule),
        run_dir: resolve(dir),
        artifacts_dir: resolve(artifactsDir(ctx, runId)),
        root: resolve(ctx.root),
        model: adapter.model ?? "",
      });
      const env = filterEnv(process.env, role.env_allow, {
        EFK_RUN_ID: runId,
        EFK_RUN_DIR: dir,
        EFK_SESSION: runId,
        EFK_ACTOR: `agent:${role.adapter ?? "unknown"}`,
        EFK_HARNESS: role.adapter ?? "unknown",
        ...(adapter.model ? { EFK_MODEL: adapter.model } : {}),
      });
      const started = Date.now();
      const workerLogPath = resolve(fpath(ctx, "runs", runId, "worker.log"));
      const workerLogOffset = existsSync(workerLogPath) ? statSync(workerLogPath).size : 0;
      activeWorkers.add(runId);
      let w;
      try {
        w = await runWorker({ cmd, cwd: ctx.root, env, timeoutMs: cfg.budgets.wall_sec * 1000, graceMs: ctx.graceMs, logPath: workerLogPath, signal: stop.signal });
      } finally {
        activeWorkers.delete(runId);
      }
      const durationMs = Math.max(0, Math.round(Date.now() - started));
      const usage = adapter.usage_log === "pi-json" ? usageFromPiLog(workerLogPath, workerLogOffset) : undefined;

      if (w.aborted && stop.signal.aborted) return;

      if (role.stage === "VERIFY") {
        const review = join(dir, "review.json");
        const reason = reviewFailureReason(review, w.timedOut, w.code);
        const bad = reason === "timeout" ? "REVIEW_TIMEOUT" : reason ? "REVIEW_INVALID" : null;
        if (bad && reason) {
          writeReviewFailureFile(dir, {
            reason,
            exit_code: w.code,
            error_code: bad,
            worker_log: workerLogPath,
          });
          const { blocked } = await withBoardLockRetry(() => reviewFailed(runCtx, runId, bad, durationMs, usage), stop.signal);
          results.push({ run_id: runId, outcome: blocked ? "blocked" : "review_failed", exit_code: w.code, error_code: blocked ? "REVIEW_FAILED_TWICE" : bad, reason });
        } else {
          await withBoardLockRetry(() => verify(runCtx, runId, review, durationMs, usage), stop.signal);
          results.push({ run_id: runId, outcome: "verified", exit_code: w.code });
        }
      } else if (w.timedOut) {
        await withBoardLockRetry(() => expireAttempt(runCtx, runId, durationMs, usage), stop.signal);
        results.push({ run_id: runId, outcome: "timeout", exit_code: w.code, error_code: "CLAIM_EXPIRED" });
      } else {
        try {
          await withBoardLockRetry(() => submit(runCtx, runId, durationMs, usage), stop.signal);
          results.push({ run_id: runId, outcome: "submitted", exit_code: w.code });
        } catch (e) {
          if (!(e instanceof EfkError)) throw e;
          results.push({ run_id: runId, outcome: w.code === 0 ? "invalid" : "worker_failed", exit_code: w.code, error_code: e.code });
        }
      }
      } finally {
        busySlots = Math.max(0, busySlots - 1);
      }
    }
  };

  const slots = Array.from({ length: parallel }, (_x, i) => runSlot(i + 1));
  try {
    await Promise.all(slots);
    return results;
  } catch (e) {
    stop.abort();
    await Promise.allSettled(slots);
    throw e;
  } finally {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
  }
}

function reviewFailureReason(path: string, timedOut: boolean, code: number | null): ReviewFailureReason | null {
  if (timedOut) return "timeout";
  if (code !== 0) return "exit_nonzero";
  if (!existsSync(path)) return "review_missing";
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as { criteria?: unknown };
    if (!Array.isArray(v.criteria)) return "criteria_not_array";
    return null;
  } catch {
    return "review_not_json";
  }
}

function writeReviewFailureFile(
  dir: string,
  payload: { reason: ReviewFailureReason; exit_code: number | null; error_code: "REVIEW_INVALID" | "REVIEW_TIMEOUT"; worker_log: string },
): void {
  const n = readdirSync(dir).filter((name) => /^review-failure-\d+\.json$/.test(name)).length + 1;
  const out = join(dir, `review-failure-${n}.json`);
  writeFileSync(out, `${JSON.stringify(scrubValue(payload), null, 2)}\n`);
}
