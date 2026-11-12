import { EfkError } from "../errors";
import type { Ctx } from "../ctx";
import { mutate } from "../state";

export function autonomyOff(ctx: Ctx, planId: string, opts: { reason?: string } = {}): { ok: true } {
  return mutate(ctx, (tx) => {
    const plan = tx.board().plans[planId];
    if (!plan) throw new EfkError("PLAN_NOT_FOUND", `No plan ${planId}.`, "Run `efk plan add <file>` first.");
    tx.emit({
      event: "plan_autonomy_revoked",
      plan_id: planId,
      plan_sha256: plan.latest_sha256,
      reason: opts.reason,
    });
    return { ok: true as const };
  });
}
