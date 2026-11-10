import type { Config, Role } from "./config";

/** Env filtering for plan-review workers matches plan-review.ts: adapter-bound role, else PLAN role. */
export function planReviewEnvRole(cfg: Config): Role | undefined {
  const planRole = cfg.roles.find((r) => r.stage === "PLAN");
  if (!cfg.plan_review) return planRole;
  return cfg.roles.find((r) => r.adapter === cfg.plan_review?.adapter) ?? planRole;
}
