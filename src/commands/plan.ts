import { copyFileSync, readFileSync } from "node:fs";
import type { Ctx } from "../ctx";
import { mutate, planPath } from "../state";
import { parsePlan } from "../plan";
import { loadConfig } from "../config";

export function planAdd(ctx: Ctx, file: string): string {
  const plan = parsePlan(readFileSync(file, "utf8"), loadConfig(ctx));
  mutate(ctx, (tx) => {
    copyFileSync(file, planPath(ctx, plan.id));
    tx.emit({ event: "plan_added", plan_id: plan.id, tier: plan.tier });
  });
  return plan.id;
}
