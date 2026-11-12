import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { humanApprovalProof, type ApprovalProof } from "../challenge";
import { loadConfig } from "../config";
import { fpath, type Ctx } from "../ctx";
import { EfkError } from "../errors";
import { readEvents, type Envelope } from "../events";
import { pidAlive } from "../lock";
import { replay, type TaskStatus } from "../replay";
import { prependOwnExecDirToPath, rewriteSelfEfkCommand } from "../shell";
import { mutate } from "../state";
import { runWorker } from "../spawn";

type CancelOpts = { reason?: string; byChat: boolean; quote?: string };
type Cleanup = "done" | "failed" | "none";

type CancelResult = { ok: true; was: string; cleanup: Cleanup };

const ALLOWED: readonly TaskStatus[] = ["queued", "claimed", "submitted", "verified_pass", "verified_fail", "blocked", "blocked_human", "blocked_founder"];

const sleep = (ms: number): void => {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
};

function workerEnv(): boolean {
  return Boolean(process.env.EFK_RUN_ID || process.env.EFK_CAPSULE_PATH);
}

function runIdsForTask(events: Envelope[], taskId: string): string[] {
  const seen = new Set<string>();
  const rows = events
    .filter((e) => e.task_id === taskId && typeof e.run_id === "string" && e.run_id.trim() !== "")
    .sort((a, b) => a.seq - b.seq);
  for (const e of rows) seen.add(String(e.run_id));
  return [...seen];
}

function waitForWorkerPidToSettle(ctx: Ctx, runId: string, timeoutMs = 30_000): void {
  const start = Date.now();
  const pidPath = fpath(ctx, "runs", runId, "worker.pid");
  while (Date.now() - start < timeoutMs) {
    if (!existsSync(pidPath)) return;
    const raw = readFileSync(pidPath, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isFinite(pid) && pid > 0 && !pidAlive(pid)) return;
    sleep(250);
  }
}

function readDuplicate(ctx: Ctx): CancelResult | null {
  const events = readEvents(ctx);
  const cleanupOpId = ctx.opId ? `${ctx.opId}-cleanup` : ctx.opId;
  const hit = [...events].reverse().find((e) => (e.op_id === ctx.opId || e.op_id === cleanupOpId) && e.event === "cancel_cleanup");
  if (!hit) return null;
  const cancelled = [...events].reverse().find((e) => e.op_id === ctx.opId && e.event === "task_cancelled");
  const cleanup = (hit.cleanup === "done" || hit.cleanup === "failed" || hit.cleanup === "none") ? hit.cleanup : "none";
  return { ok: true, was: cancelled?.was ?? "unknown", cleanup };
}

export async function cancel(ctx: Ctx, taskId: string, opts: CancelOpts): Promise<CancelResult> {
  if (workerEnv())
    throw new EfkError("APPROVAL_FROM_WORKER", "Cancel is refused from worker/check environments.", "Run this command from a human terminal/chat session.");

  const reason = opts.reason?.trim() ?? "";
  if (reason === "") throw new EfkError("USAGE", "Cancel needs a non-empty --reason.", "Pass `--reason \"<why>\"`.");

  const dup = readDuplicate(ctx);
  if (dup) return dup;

  const cfg = loadConfig(ctx);
  const board = replay(readEvents(ctx));
  const pre = board.tasks[taskId];
  if (!pre || !ALLOWED.includes(pre.status)) {
    throw new EfkError("INVALID_STATE", `Task ${taskId} is ${pre?.status ?? "unknown"}; cancel is allowed only for non-terminal tasks.`, "Check `efk board`.");
  }

  const proof: ApprovalProof = await humanApprovalProof(ctx, cfg, `Cancel ${taskId} from ${pre.status}?`, { byChat: opts.byChat, quote: opts.quote });

  const cancelled = mutate(ctx, (tx) => {
    const t = tx.board().tasks[taskId];
    if (!t || !ALLOWED.includes(t.status)) {
      throw new EfkError("INVALID_STATE", `Task ${taskId} is ${t?.status ?? "unknown"}; cancel is allowed only for non-terminal tasks.`, "Check `efk board`.");
    }
    tx.emit({
      event: "task_cancelled",
      task_id: t.task_id,
      plan_id: t.plan_id,
      lineage_id: t.lineage_id,
      role: t.role,
      tier: t.tier,
      attempt: t.attempt,
      run_id: t.run_id,
      status: "cancelled",
      reason,
      was: t.status,
      approved_via: proof.approved_via,
      quote: proof.quote,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
    });
    return { taskId: t.task_id, was: t.status, attempt: t.attempt, runId: t.run_id };
  }, {
    onDuplicate: (events) => {
      const ev = [...events].reverse().find((e) => e.op_id === ctx.opId && e.event === "task_cancelled");
      return { taskId: ev?.task_id ?? taskId, was: ev?.was ?? "unknown", attempt: ev?.attempt ?? 0, runId: ev?.run_id ?? null };
    },
  });

  if ((cancelled.was === "claimed" || cancelled.was === "submitted") && cancelled.runId) {
    waitForWorkerPidToSettle(ctx, cancelled.runId);
  }

  const events = readEvents(ctx);
  const runIds = runIdsForTask(events, cancelled.taskId);
  const latestRun = runIds.at(-1) ?? null;
  const cleanupCmd = cfg.cancel.command.trim();

  let cleanup: Cleanup = "none";
  let cleanupExit: number | null = null;

  if (cleanupCmd !== "") {
    const logPath = latestRun
      ? fpath(ctx, "runs", latestRun, "cancel.log")
      : fpath(ctx, "cancel", `${cancelled.taskId}.log`);
    mkdirSync(resolve(logPath, ".."), { recursive: true });

    const result = await runWorker({
      cmd: rewriteSelfEfkCommand(cleanupCmd),
      cwd: ctx.root,
      env: prependOwnExecDirToPath({
        ...process.env,
        EFK_TASK_ID: cancelled.taskId,
        EFK_RUN_IDS: runIds.join(" "),
        EFK_ARTIFACTS_ROOT: resolve(fpath(ctx, "artifacts")),
        EFK_CANCEL_REASON: reason,
      }),
      timeoutMs: 300_000,
      graceMs: ctx.graceMs,
      logPath,
    });

    if (!result.timedOut && result.code === 0) {
      cleanup = "done";
    } else {
      cleanup = "failed";
      cleanupExit = result.timedOut ? 124 : (result.code ?? 1);
    }
  }

  mutate({ ...ctx, opId: `${ctx.opId}-cleanup` }, (tx) => {
    const t = tx.board().tasks[cancelled.taskId];
    tx.emit({
      event: "cancel_cleanup",
      task_id: cancelled.taskId,
      plan_id: t?.plan_id ?? null,
      lineage_id: t?.lineage_id ?? null,
      role: t?.role ?? null,
      tier: t?.tier ?? null,
      attempt: t?.attempt ?? cancelled.attempt,
      run_id: latestRun,
      cleanup,
      cleanup_exit: cleanupExit,
    });
  }, { onDuplicate: () => {} });

  return { ok: true, was: cancelled.was, cleanup };
}
