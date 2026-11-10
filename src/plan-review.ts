import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Ctx } from "./ctx";
import type { Board } from "./replay";

export const PLAN_REVIEW_FILE = "plan-review.json";

export function planReviewSha8(sha256: string | null): string | null {
  return sha256 ? sha256.slice(0, 8) : null;
}

export function planReviewPath(ctx: Ctx, planId: string, planSha256: string | null): string | null {
  const sha8 = planReviewSha8(planSha256);
  if (!sha8) return null;
  return resolve(join(ctx.root, ".factory", "plan-reviews", planId, sha8, PLAN_REVIEW_FILE));
}

export function readPlanReviewBytes(ctx: Ctx, planId: string, planSha256: string | null): string {
  const p = planReviewPath(ctx, planId, planSha256);
  if (!p || !existsSync(p)) return "";
  return readFileSync(p, "utf8");
}

export function hasPassingPlanReview(board: Board, planId: string): boolean {
  const p = board.plans[planId];
  if (!p?.latest_sha256) return false;
  return p.review_verdict === "pass" && p.reviewed_sha256 === p.latest_sha256;
}
