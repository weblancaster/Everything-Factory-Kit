import type { Ctx } from "../ctx";
import { assertConfirm, humanApprovalProof, humanChallenge, type ApprovalProof } from "../challenge";
import { loadConfig } from "../config";
import { EfkError } from "../errors";
import { readEvents } from "../events";
import { replay, type TaskState } from "../replay";
import { mutate } from "../state";
import { blockedConfirm } from "./pending";

type UnblockOpts = { byChat: boolean; quote?: string; confirm?: string };

function workerEnv(): boolean {
  return Boolean(process.env.EFK_RUN_ID || process.env.EFK_CAPSULE_PATH);
}

function readTarget(ctx: Ctx, taskId: string): TaskState {
  const t = replay(readEvents(ctx)).tasks[taskId];
  if (!t) throw new EfkError("INVALID_STATE", `Task ${taskId} is not on the board.`, "Use `efk pending --json` and unblock a listed blocked task.");
  if (t.status !== "blocked" && t.status !== "blocked_founder" && t.status !== "blocked_human")
    throw new EfkError("INVALID_STATE", `Task ${taskId} is ${t.status}, expected blocked.`, "Use `efk pending --json` to find a blocked task.");
  return t;
}

function targetStatus(s: TaskState["status"]): "queued" | "verified_pass" {
  return s === "blocked" ? "verified_pass" : "queued";
}

export async function unblock(ctx: Ctx, taskId: string, opts: UnblockOpts): Promise<{ ok: true }> {
  if (workerEnv())
    throw new EfkError("APPROVAL_FROM_WORKER", "Unblock is refused from worker/check environments.", "Run this command from a human terminal/chat session.");
  const cfg = loadConfig(ctx);
  const pre = readTarget(ctx, taskId);
  const confirm = blockedConfirm(pre);
  const what = `Unblock ${taskId}`;

  let proof: ApprovalProof;
  if (opts.byChat) {
    proof = await humanApprovalProof(ctx, cfg, `Unblock ${taskId} from ${pre.status}?`, opts);
    assertConfirm(opts, confirm, what);
  } else {
    assertConfirm(opts, confirm, what);
    const challenge_sha256 = await humanChallenge(ctx, `Unblock ${taskId} from ${pre.status}?`);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  return mutate(ctx, (tx) => {
    const t = tx.board().tasks[taskId];
    if (!t) throw new EfkError("INVALID_STATE", `Task ${taskId} is not on the board.`, "Use `efk pending --json` and unblock a listed blocked task.");
    if (t.status !== "blocked" && t.status !== "blocked_founder" && t.status !== "blocked_human")
      throw new EfkError("INVALID_STATE", `Task ${taskId} is ${t.status}, expected blocked.`, "Use `efk pending --json` to find a blocked task.");

    assertConfirm(opts, blockedConfirm(t), what);
    tx.emit({
      event: "unblocked",
      task_id: t.task_id,
      plan_id: t.plan_id,
      run_id: t.run_id,
      lineage_id: t.lineage_id,
      role: t.role,
      tier: t.tier,
      attempt: t.attempt,
      status: targetStatus(t.status),
      approved_via: proof.approved_via,
      quote: proof.quote,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
    });
    return { ok: true as const };
  });
}
