import { EfkError } from "../errors";
import type { Ctx } from "../ctx";
import { founderApprovalProof, founderChallenge, type ApprovalProof } from "../challenge";
import { loadPlan } from "../plan";
import { mutate, planPath, planSha, readApprovals, writeApprovals, effectiveTier } from "../state";
import { existsSync } from "node:fs";
import { loadConfig } from "../config";

export async function approve(ctx: Ctx, planId: string, opts: { byChat: boolean; quote?: string } = { byChat: false }): Promise<void> {
  let proof: ApprovalProof;
  if (opts.byChat) {
    const cfg = loadConfig(ctx);
    proof = await founderApprovalProof(ctx, cfg, `Approve plan ${planId}?`, opts); // approval check first: nothing is touched when refused
  } else {
    const challenge_sha256 = await founderChallenge(ctx, `Approve plan ${planId}?`); // keep legacy refusal order for non-initialized/non-TTY calls
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }
  if (!existsSync(planPath(ctx, planId))) throw new EfkError("PLAN_NOT_FOUND", `No plan ${planId}.`, "Run `efk plan add <file>` first.");
  mutate(ctx, (tx) => {
    const plan = loadPlan(ctx, tx.cfg, planId);
    const approved_at = ctx.now().toISOString();
    writeApprovals(ctx, [...readApprovals(ctx).filter((a) => a.plan_id !== planId), {
      plan_id: planId,
      plan_sha256: planSha(ctx, planId),
      approved_at,
      challenge_sha256: proof.challenge_sha256,
      approved_via: proof.approved_via,
      quote: proof.quote,
    }]);
    tx.emit({ event: "plan_approved", plan_id: planId, tier: plan.tier, approved_via: proof.approved_via, quote_sha256: proof.quote_sha256 });
    for (const t of plan.tasks) {
      const task_id = `${planId}.${t.id}`;
      if (tx.board().tasks[task_id]) continue; // re-approval after an edit keeps existing tasks
      tx.emit({
        event: "task_queued", plan_id: planId, task_id, lineage_id: task_id, role: t.role, status: "queued",
        tier: effectiveTier(tx.cfg, plan.tier, t.role, t.checks, []),
      });
    }
  });
}
