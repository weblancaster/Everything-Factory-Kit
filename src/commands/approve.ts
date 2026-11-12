import { EfkError } from "../errors";
import type { Ctx } from "../ctx";
import { assertConfirm, humanApprovalProof, humanChallenge, type ApprovalProof } from "../challenge";
import { loadPlan } from "../plan";
import { mutate, effectiveTier, needsMigrate } from "../state";
import { loadConfig } from "../config";
import { replay } from "../replay";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { planConfirm } from "./pending";
import { hasPassingPlanReview, readPlanReviewBytes } from "../plan-review";

export async function approve(ctx: Ctx, planId: string, opts: { byChat: boolean; quote?: string; confirm?: string; autonomous?: boolean; autonomousSource?: "flag" | "default" } = { byChat: false }): Promise<{ ok: true; duplicate?: true }> {
  // Preflight before founder challenge.
  if (needsMigrate(ctx)) throw new EfkError("LOG_NEEDS_MIGRATE", "This log is v1.", "Run `efk migrate` before mutating commands.");
  const cfg = loadConfig(ctx);
  const requestedByDefault = opts.autonomous === true && opts.autonomousSource === "default";
  if (opts.autonomous && !cfg.autonomy.allow) {
    if (requestedByDefault) {
      opts.autonomous = false;
      process.stdout.write("notice: autonomy.default is on, but this factory disallows autonomous approval; approving non-autonomously.\n");
    } else {
      throw new EfkError("AUTONOMY_NOT_ALLOWED", "Autonomous approval is not enabled in this factory config.", "Set `autonomy: { allow: true }` in efk.yaml, then retry.");
    }
  }
  const events = readEvents(ctx);
  const board = replay(events);
  const planState = board.plans[planId];
  if (!planState?.plan_body) throw new EfkError("PLAN_NOT_FOUND", `No plan ${planId}.`, "Run `efk plan add <file>` first.");
  if (cfg.plan_review?.required && !hasPassingPlanReview(board, planId))
    throw new EfkError("PLAN_NOT_REVIEWED", `Plan ${planId} does not have a passing independent review for its current content.`, `Run \`efk plan review ${planId}\` and address review blockers first.`);
  if (ctx.opId && events.some((e) => e.event === "plan_approved" && e.op_id === ctx.opId)) return { ok: true, duplicate: true };
  const current = board.state_version;
  if (ctx.expectVersion !== null && current !== ctx.expectVersion)
    throw new EfkError("STATE_VERSION_CONFLICT", `Board is at state_version ${current}, caller had ${ctx.expectVersion}.`, "Re-read the board and retry.");

  let proof: ApprovalProof;
  const what = `Plan ${planId}`;
  const reviewBytes = readPlanReviewBytes(ctx, planId, planState.latest_sha256);
  if (opts.byChat) {
    proof = await humanApprovalProof(ctx, cfg, `Approve plan ${planId}?`, opts);
    assertConfirm(opts, planConfirm(board, planId, reviewBytes), what);
  } else {
    assertConfirm(opts, planConfirm(board, planId, reviewBytes), what);
    const challenge_sha256 = await humanChallenge(ctx, `Approve plan ${planId}?`);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  return mutate(ctx, (tx) => {
    const latest = tx.board().plans[planId]?.latest_sha256 ?? null;
    assertConfirm(opts, planConfirm(tx.board(), planId, readPlanReviewBytes(ctx, planId, latest)), what);
    if (opts.autonomous && !tx.cfg.autonomy.allow)
      throw new EfkError("AUTONOMY_NOT_ALLOWED", "Autonomous approval is not enabled in this factory config.", "Set `autonomy: { allow: true }` in efk.yaml, then retry.");
    const plan = loadPlan(ctx, tx.cfg, planId);
    if (tx.cfg.plan_review?.required && !hasPassingPlanReview(tx.board(), planId))
      throw new EfkError("PLAN_NOT_REVIEWED", `Plan ${planId} does not have a passing independent review for its current content.`, `Run \`efk plan review ${planId}\` and address review blockers first.`);
    const body = tx.board().plans[planId]?.plan_body ?? "";
    const plan_sha256 = sha256(body);
    tx.emit({
      event: "plan_approved",
      plan_id: planId,
      tier: plan.tier,
      approved_via: proof.approved_via,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
      quote: proof.quote,
      plan_sha256,
      autonomous: opts.autonomous === true,
    });

    const existingIds = new Set(Object.keys(tx.board().tasks).filter((id) => id.startsWith(`${planId}.`)));
    const planTaskIds = new Set(plan.tasks.map((t) => `${planId}.${t.id}`));

    for (const t of plan.tasks) {
      const task_id = `${planId}.${t.id}`;
      const existing = tx.board().tasks[task_id];
      const shouldQueue =
        !existing ||
        ((existing.status === "blocked_founder" || existing.status === "blocked_human") && existing.queued_plan_sha256 !== plan_sha256);
      if (!shouldQueue) continue;
      tx.emit({
        event: "task_queued", plan_id: planId, task_id, lineage_id: task_id, role: t.role, status: "queued",
        tier: effectiveTier(tx.cfg, plan.tier, t.role, t.checks, []),
        plan_sha256,
      });
    }

    for (const id of existingIds) {
      if (planTaskIds.has(id)) continue;
      const t = tx.board().tasks[id];
      if (!t || t.status !== "queued") continue;
      tx.emit({ event: "task_cancelled", task_id: id, plan_id: t.plan_id, lineage_id: t.lineage_id, role: t.role, status: "cancelled", tier: t.tier, attempt: t.attempt, run_id: t.run_id });
    }
    return { ok: true };
  }, {
    onDuplicate: () => ({ ok: true }),
  });
}
