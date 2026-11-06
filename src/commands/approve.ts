import { EfkError } from "../errors";
import type { Ctx } from "../ctx";
import { founderChallenge } from "../challenge";
import { loadPlan } from "../plan";
import { mutate, planPath, planSha, readApprovals, writeApprovals, effectiveTier } from "../state";
import { existsSync } from "node:fs";

export async function approve(ctx: Ctx, planId: string): Promise<void> {
  const challenge_sha256 = await founderChallenge(ctx, `Approve plan ${planId}?`); // TTY check first: nothing is touched when refused
  if (!existsSync(planPath(ctx, planId))) throw new EfkError("PLAN_NOT_FOUND", `No plan ${planId}.`, "Run `efk plan add <file>` first.");
  mutate(ctx, (tx) => {
    const plan = loadPlan(ctx, tx.cfg, planId);
    const approved_at = ctx.now().toISOString();
    writeApprovals(ctx, [...readApprovals(ctx).filter((a) => a.plan_id !== planId), { plan_id: planId, plan_sha256: planSha(ctx, planId), approved_at, challenge_sha256 }]);
    tx.emit({ event: "plan_approved", plan_id: planId, tier: plan.tier });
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
