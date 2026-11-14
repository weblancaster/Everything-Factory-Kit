import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
import { pruneRunsForCtx } from "../prune-runs";

export type ReviewFailureReason = "timeout" | "exit_nonzero" | "review_missing" | "review_not_json" | "criteria_not_array";

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 15000, 15000, 15000, 15000, 15000];
const MAX_LOCK_RETRIES = 10;

async function retryOnBoardLocked<T>(fn: () => T | Promise<T>): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof EfkError && e.code === "BOARD_LOCKED" && attempt < MAX_LOCK_RETRIES) {
        const delay = BACKOFF_MS[attempt] ?? 15000;
        attempt++;
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      throw e;
    }
  }
}
export type LoopRun = {
  run_id: string;
  outcome: "submitted" | "verified" | "review_failed" | "blocked" | "timeout" | "worker_failed" | "invalid" | "cancelled";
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
export async function runLoop(ctx: Ctx, roleId: string, opts: { once?: boolean } = {}): Promise<LoopRun[]> {
  const cfg = loadConfig(ctx);
  const role = cfg.roles.find((r) => r.id === roleId);
  if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "See .factory/efk.yaml.");
  if (role.stage !== "PRODUCE" && role.stage !== "VERIFY") throw new EfkError("ROLE_NOT_PULLABLE", `${roleId} is a ${role.stage} role.`, "run-loop drives PRODUCE and VERIFY roles only.");
  const adapter = role.adapter ? cfg.adapters[role.adapter] : undefined;
  if (!adapter || adapter.mode !== "run" || !adapter.worker_cmd)
    throw new EfkError("ROLE_NOT_RUNNABLE", `Role ${roleId} has no adapter with mode: run.`, "Set roles[].adapter to an adapter with a worker_cmd, or work this role in pull mode with `efk next`.");

  try {
    pruneRunsForCtx(ctx);
  } catch {
    /* retention is best-effort */
  }
  const results: LoopRun[] = [];
  for (;;) {
    const queued = Object.values(replay(readEvents(ctx)).tasks)
      .filter((t) => t.status === "queued" && t.role === roleId)
      .sort((a, b) => a.queued_seq - b.queued_seq)[0];
    const nextRunId = queued ? `${queued.task_id}-a${queued.attempt + 1}` : "run-loop";
    const opId = `${ctx.opId || "run-loop"}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const runCtx = {
      ...ctx,
      harness: role.adapter ?? null,
      model: adapter.model ?? null,
      actor: { kind: "agent" as const, id: role.adapter ?? "unknown", session: nextRunId },
      opId,
    };
    const n = next(runCtx, roleId) as { task: string | null; run_id?: string; capsule?: string };
    if (!n.task || !n.run_id || !n.capsule) return results;
    const taskId = n.task;

    const dir = runDir(ctx, n.run_id);
    const cmd = interpolate(adapter.worker_cmd, {
      capsule_path: join(ctx.root, n.capsule),
      run_dir: resolve(dir),
      artifacts_dir: resolve(artifactsDir(ctx, n.run_id)),
      root: resolve(ctx.root),
      model: adapter.model ?? "",
    });
    const env = filterEnv(process.env, role.env_allow, {
      EFK_RUN_ID: n.run_id,
      EFK_RUN_DIR: dir,
      EFK_SESSION: n.run_id,
      EFK_ACTOR: `agent:${role.adapter ?? "unknown"}`,
      EFK_HARNESS: role.adapter ?? "unknown",
      ...(adapter.model ? { EFK_MODEL: adapter.model } : {}),
    });
    const started = Date.now();
    const workerLogPath = resolve(fpath(ctx, "runs", n.run_id, "worker.log"));
    const workerLogOffset = existsSync(workerLogPath) ? statSync(workerLogPath).size : 0;
    const pidPath = fpath(ctx, "runs", n.run_id, "worker.pid");
    writeFileSync(pidPath, "pending\n");

    const statusBeforeSpawn = replay(readEvents(ctx)).tasks[taskId]?.status;
    if (statusBeforeSpawn === "cancelled") {
      if (existsSync(pidPath)) {
        try {
          unlinkSync(pidPath);
        } catch {
          /* noop */
        }
      }
      results.push({ run_id: n.run_id, outcome: "cancelled", exit_code: null });
      if (opts.once) return results;
      continue;
    }

    let w;
    try {
      w = await runWorker({
        cmd,
        cwd: ctx.root,
        env,
        timeoutMs: cfg.budgets.wall_sec * 1000,
        graceMs: ctx.graceMs,
        logPath: workerLogPath,
        onSpawnPid: (pid) => writeFileSync(pidPath, `${pid}\n`),
        shouldStop: () => replay(readEvents(ctx)).tasks[taskId]?.status === "cancelled",
      });
    } finally {
      if (existsSync(pidPath)) {
        try {
          unlinkSync(pidPath);
        } catch {
          /* noop */
        }
      }
    }
    const durationMs = Math.max(0, Math.round(Date.now() - started));
    const usage = adapter.usage_log === "pi-json" ? usageFromPiLog(workerLogPath, workerLogOffset) : undefined;
    const statusAfterWorker = replay(readEvents(ctx)).tasks[taskId]?.status;
    if (w.stopped || statusAfterWorker === "cancelled") {
      results.push({ run_id: n.run_id, outcome: "cancelled", exit_code: w.code });
      if (opts.once) return results;
      continue;
    }

    if (role.stage === "VERIFY") {
      const review = join(dir, "review.json");
      const reason = reviewFailureReason(review, w.timedOut, w.code);
      const bad = reason === "timeout" ? "REVIEW_TIMEOUT" : reason ? "REVIEW_INVALID" : null;
      const verifyOpCtx = { ...runCtx, opId: `${opId}-verify` };
      if (bad && reason) {
        writeReviewFailureFile(dir, {
          reason,
          exit_code: w.code,
          error_code: bad,
          worker_log: workerLogPath,
        });
        try {
          const runId = n.run_id;
          const { blocked } = await retryOnBoardLocked(() => reviewFailed(verifyOpCtx, runId, bad, durationMs, usage));
          results.push({ run_id: runId, outcome: blocked ? "blocked" : "review_failed", exit_code: w.code, error_code: blocked ? "REVIEW_FAILED_TWICE" : bad, reason });
        } catch (e) {
          if (e instanceof EfkError && e.code === "BOARD_LOCKED") {
            results.push({ run_id: n.run_id, outcome: "review_failed", exit_code: w.code, error_code: "BOARD_LOCKED", reason });
          } else {
            throw e;
          }
        }
      } else {
        try {
          const runId = n.run_id;
          await retryOnBoardLocked(() => verify(verifyOpCtx, runId, review, durationMs, usage));
          results.push({ run_id: runId, outcome: "verified", exit_code: w.code });
        } catch (e) {
          if (e instanceof EfkError && e.code === "BOARD_LOCKED") {
            results.push({ run_id: n.run_id, outcome: "verified", exit_code: w.code, error_code: "BOARD_LOCKED" });
          } else {
            throw e;
          }
        }
      }
    } else if (w.timedOut) {
      try {
        const runId = n.run_id;
        const expireOpCtx = { ...runCtx, opId: `${opId}-expire` };
        await retryOnBoardLocked(() => expireAttempt(expireOpCtx, runId, durationMs, usage));
        results.push({ run_id: runId, outcome: "timeout", exit_code: w.code, error_code: "CLAIM_EXPIRED" });
      } catch (e) {
        if (e instanceof EfkError && e.code === "BOARD_LOCKED") {
          results.push({ run_id: n.run_id, outcome: "timeout", exit_code: w.code, error_code: "BOARD_LOCKED" });
        } else {
          throw e;
        }
      }
    } else {
      try {
        const runId = n.run_id;
        const submitOpCtx = { ...runCtx, opId: `${opId}-submit` };
        await retryOnBoardLocked(() => submit(submitOpCtx, runId, durationMs, usage));
        results.push({ run_id: runId, outcome: "submitted", exit_code: w.code });
      } catch (e: any) {
        if (!(e instanceof EfkError)) throw e;
        if (e.code === "BOARD_LOCKED") {
          results.push({ run_id: n.run_id, outcome: "submitted", exit_code: w.code, error_code: "BOARD_LOCKED" });
        } else {
          results.push({ run_id: n.run_id, outcome: w.code === 0 ? "invalid" : "worker_failed", exit_code: w.code, error_code: e.code });
        }
      }
    }
    if (opts.once) return results;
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
