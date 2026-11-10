import { existsSync, readFileSync } from "node:fs";
import { assertConfirm, humanApprovalProof, type ApprovalProof } from "../challenge";
import { loadConfig } from "../config";
import { fpath, type Ctx } from "../ctx";
import { EfkError } from "../errors";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { readPlanReviewBytes } from "../plan-review";
import { replay, type TaskState } from "../replay";
import { scrubString } from "../scrub";
import { assertPlanIntact, mutate } from "../state";
import { planConfirm, releaseConfirm } from "./pending";

type RejectOpts = {
  reason?: string;
  byChat: boolean;
  quote?: string;
  confirm?: string;
};

const base = (t: TaskState) => ({
  task_id: t.task_id,
  plan_id: t.plan_id,
  run_id: t.run_id,
  lineage_id: t.lineage_id,
  role: t.role,
  tier: t.tier,
  attempt: t.attempt,
});

function readVerifiedHeadSha(ctx: Ctx, run: string): string | null {
  const p = fpath(ctx, "runs", run, "verified-head.json");
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as unknown;
    return typeof j === "object" && j !== null && "head_sha" in j && typeof (j as { head_sha?: unknown }).head_sha === "string" && /^[0-9a-f]{40}$/.test((j as { head_sha: string }).head_sha)
      ? (j as { head_sha: string }).head_sha
      : null;
  } catch {
    return null;
  }
}

function readPrHeadSha(ctx: Ctx, run: string): string | null {
  const p = fpath(ctx, "artifacts", run, "pr.json");
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as unknown;
    return typeof j === "object" && j !== null && "head_sha" in j && typeof (j as { head_sha?: unknown }).head_sha === "string" && /^[0-9a-f]{40}$/.test((j as { head_sha: string }).head_sha)
      ? (j as { head_sha: string }).head_sha
      : null;
  } catch {
    return null;
  }
}

export async function reject(ctx: Ctx, targetId: string, opts: RejectOpts): Promise<{ ok: true }> {
  const rawReason = opts.reason?.trim() ?? "";
  if (rawReason === "") {
    throw new EfkError("USAGE", "Rejection needs a non-empty --reason.", "Pass `--reason \"<why>\"`.");
  }
  const cleanReason = scrubString(rawReason).slice(0, 500);

  const cfg = loadConfig(ctx);
  const events = readEvents(ctx);
  const board = replay(events);

  const isPlan = Boolean(board.plans[targetId]?.plan_body);
  const task = Object.values(board.tasks).find((t) => t.run_id === targetId);

  if (!isPlan && !task) {
    throw new EfkError("RUN_NOT_FOUND", `no plan or run ${targetId}`, "Pass a valid plan id or run id.");
  }

  let proof: ApprovalProof;

  if (isPlan) {
    const planState = board.plans[targetId]!;
    const what = `Reject plan ${targetId}`;
    const reviewBytes = readPlanReviewBytes(ctx, targetId, planState.latest_sha256);
    const expectedConfirm = planConfirm(board, targetId, reviewBytes);

    if (opts.byChat) {
      proof = await humanApprovalProof(ctx, cfg, `Reject plan ${targetId}?`, opts);
      assertConfirm(opts, expectedConfirm, what);
    } else {
      assertConfirm(opts, expectedConfirm, what);
      proof = await humanApprovalProof(ctx, cfg, `Reject plan ${targetId}?`, opts);
    }

    return mutate(ctx, (tx) => {
      const currentBoard = tx.board();
      const currentPlan = currentBoard.plans[targetId];
      if (!currentPlan?.plan_body) {
        throw new EfkError("PLAN_NOT_FOUND", `No plan ${targetId}.`, "Pass a valid plan id.");
      }
      const latest = currentPlan.latest_sha256 ?? null;
      assertConfirm(opts, planConfirm(currentBoard, targetId, readPlanReviewBytes(ctx, targetId, latest)), what);
      const body = currentPlan.plan_body ?? "";
      const plan_sha256 = sha256(body);

      tx.emit({
        event: "plan_rejected",
        plan_id: targetId,
        plan_sha256,
        reason: cleanReason,
        approved_via: proof.approved_via,
        quote_sha256: proof.quote_sha256,
        challenge_sha256: proof.challenge_sha256,
        quote: proof.quote,
      });

      return { ok: true as const };
    });
  }

  // Release rejection
  const run = targetId;
  const humanTier = task!.tier === "FOUNDER" || task!.tier === "HUMAN";
  if (!humanTier || task!.status !== "verified_pass") {
    throw new EfkError("INVALID_STATE", `Task for run ${run} is ${task!.status} (tier ${task!.tier}), expected verified_pass with HUMAN/FOUNDER tier.`, "Check `efk board`.");
  }

  assertPlanIntact(ctx, task!.plan_id);
  const what = `Reject release ${run}`;
  const expectedConfirm = releaseConfirm(ctx, run);

  if (opts.byChat) {
    proof = await humanApprovalProof(ctx, cfg, `Reject release ${run} (tier ${task!.tier})?`, opts);
    assertConfirm(opts, expectedConfirm, what);
  } else {
    assertConfirm(opts, expectedConfirm, what);
    proof = await humanApprovalProof(ctx, cfg, `Reject release ${run} (tier ${task!.tier})?`, opts);
  }

  return mutate(ctx, (tx) => {
    const t = Object.values(tx.board().tasks).find((x) => x.run_id === run);
    if (!t) throw new EfkError("RUN_NOT_FOUND", `no plan or run ${run}`, "Use a valid run id.");
    if (t.status !== "verified_pass") {
      throw new EfkError("INVALID_STATE", `Task ${t.task_id} is ${t.status}, expected verified_pass.`, "Check `efk board`.");
    }
    assertPlanIntact(ctx, t.plan_id);
    assertConfirm(opts, releaseConfirm(ctx, run), what);

    const verifiedHead = readVerifiedHeadSha(ctx, run) ?? readPrHeadSha(ctx, run);
    const mergedHead = readPrHeadSha(ctx, run);
    const headMatches = verifiedHead !== null && mergedHead !== null ? verifiedHead === mergedHead : true;

    tx.emit({
      event: "release_rejected",
      ...base(t),
      status: "verified_pass",
      head_matches: headMatches,
      reason: cleanReason,
      approved_via: proof.approved_via,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
      quote: proof.quote,
    });

    const blockedStatus = t.tier === "HUMAN" ? "blocked_human" : "blocked_founder";
    tx.emit({
      event: "requeued",
      ...base(t),
      status: t.attempt - t.attempt_base >= 2 ? blockedStatus : "queued",
    });

    return { ok: true as const };
  });
}
