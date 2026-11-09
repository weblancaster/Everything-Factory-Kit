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
export async function runLoop(ctx: Ctx, roleId: string, opts: { once?: boolean } = {}): Promise<LoopRun[]> {
  const cfg = loadConfig(ctx);
  const role = cfg.roles.find((r) => r.id === roleId);
  if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "See .factory/efk.yaml.");
  if (role.stage !== "PRODUCE" && role.stage !== "VERIFY") throw new EfkError("ROLE_NOT_PULLABLE", `${roleId} is a ${role.stage} role.`, "run-loop drives PRODUCE and VERIFY roles only.");
  const adapter = role.adapter ? cfg.adapters[role.adapter] : undefined;
  if (!adapter || adapter.mode !== "run" || !adapter.worker_cmd)
    throw new EfkError("ROLE_NOT_RUNNABLE", `Role ${roleId} has no adapter with mode: run.`, "Set roles[].adapter to an adapter with a worker_cmd, or work this role in pull mode with `efk next`.");

  const results: LoopRun[] = [];
  for (;;) {
    const claimed = Object.values(replay(readEvents(ctx)).tasks).filter((t) => t.status === "claimed").length;
    if (claimed >= cfg.budgets.max_active_runs) throw new EfkError("MAX_ACTIVE_RUNS", `${claimed} runs already claimed (max_active_runs ${cfg.budgets.max_active_runs}).`, "Submit or let those claims expire first.");
    const queued = Object.values(replay(readEvents(ctx)).tasks)
      .filter((t) => t.status === "queued" && t.role === roleId)
      .sort((a, b) => a.queued_seq - b.queued_seq)[0];
    const nextRunId = queued ? `${queued.task_id}-a${queued.attempt + 1}` : "run-loop";
    const runCtx = {
      ...ctx,
      harness: role.adapter ?? null,
      model: adapter.model ?? null,
      actor: { kind: "agent" as const, id: role.adapter ?? "unknown", session: nextRunId },
      opId: `${ctx.opId || "run-loop"}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    };
    const n = next(runCtx, roleId) as { task: string | null; run_id?: string; capsule?: string };
    if (!n.task || !n.run_id || !n.capsule) return results;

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
    const w = await runWorker({ cmd, cwd: ctx.root, env, timeoutMs: cfg.budgets.wall_sec * 1000, graceMs: ctx.graceMs, logPath: workerLogPath });
    const durationMs = Math.max(0, Math.round(Date.now() - started));
    const usage = adapter.usage_log === "pi-json" ? usageFromPiLog(workerLogPath, workerLogOffset) : undefined;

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
        const { blocked } = reviewFailed(runCtx, n.run_id, bad, durationMs, usage);
        results.push({ run_id: n.run_id, outcome: blocked ? "blocked" : "review_failed", exit_code: w.code, error_code: blocked ? "REVIEW_FAILED_TWICE" : bad, reason });
      } else {
        verify(runCtx, n.run_id, review, durationMs, usage);
        results.push({ run_id: n.run_id, outcome: "verified", exit_code: w.code });
      }
    } else if (w.timedOut) {
      expireAttempt(runCtx, n.run_id, durationMs, usage);
      results.push({ run_id: n.run_id, outcome: "timeout", exit_code: w.code, error_code: "CLAIM_EXPIRED" });
    } else {
      try {
        submit(runCtx, n.run_id, durationMs, usage);
        results.push({ run_id: n.run_id, outcome: "submitted", exit_code: w.code });
      } catch (e) {
        if (!(e instanceof EfkError)) throw e;
        results.push({ run_id: n.run_id, outcome: w.code === 0 ? "invalid" : "worker_failed", exit_code: w.code, error_code: e.code });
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
