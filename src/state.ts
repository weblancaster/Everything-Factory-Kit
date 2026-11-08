import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { EfkError } from "./errors";
import { fpath, type Ctx } from "./ctx";
import { loadConfig, tierMax, type Config } from "./config";
import { appendLine, buildEvent, readEvents, type EmitInput, type Envelope, type Tier } from "./events";
import { acquireLock } from "./lock";
import { canonicalJson, replay, type Board, type TaskState } from "./replay";
import { sha256 } from "./hash";

export type Approval = {
  plan_id: string;
  plan_sha256: string;
  approved_at: string;
  challenge_sha256: string | null;
  approved_via?: "chat" | "tty";
  quote?: string;
};

export const planPath = (ctx: Ctx, id: string) => fpath(ctx, "plans", `${id}.yaml`);
export const runDir = (ctx: Ctx, run: string) => fpath(ctx, "runs", run);
export const artifactsDir = (ctx: Ctx, run: string) => fpath(ctx, "artifacts", run);

export function readApprovals(ctx: Ctx): Approval[] {
  const p = fpath(ctx, "approvals.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Approval[]) : [];
}
export function writeApprovals(ctx: Ctx, list: Approval[]): void {
  const tmp = fpath(ctx, "approvals.json.tmp");
  writeFileSync(tmp, canonicalJson(list));
  renameSync(tmp, fpath(ctx, "approvals.json"));
}

export const planSha = (ctx: Ctx, id: string): string => sha256(readFileSync(planPath(ctx, id)));

/** Throws if the plan is unapproved or edited since approval. */
export function assertPlanIntact(ctx: Ctx, planId: string): void {
  const a = readApprovals(ctx).find((x) => x.plan_id === planId);
  if (!a) throw new EfkError("PLAN_NOT_APPROVED", `Plan ${planId} is not approved.`, `Run \`efk approve ${planId}\`.`);
  if (!existsSync(planPath(ctx, planId)) || planSha(ctx, planId) !== a.plan_sha256)
    throw new EfkError("PLAN_CHANGED_SINCE_APPROVAL", `Plan ${planId} changed after approval.`, `Review the edit, then re-run \`efk approve ${planId}\`.`);
}

export type Tx = {
  ctx: Ctx;
  cfg: Config;
  emit: (p: EmitInput) => Envelope;
  board: () => Board;
  /** Ends the current attempt: back to queued, or blocked_founder once the lineage has used 2 attempts. */
  endAttempt: (t: TaskState, code: "TAMPER_DETECTED" | "RESULT_INVALID" | "CLAIM_EXPIRED", durationMs?: number) => void;
};

const MAX_ATTEMPTS = 2;

/** Every state change goes through here: lock, corruption check, version check, claim-expiry sweep, board rewrite. */
export function mutate<T>(ctx: Ctx, fn: (tx: Tx) => T): T {
  const cfg = loadConfig(ctx);
  const lock = acquireLock(ctx);
  let events: Envelope[] = [];
  let loaded = false;
  try {
    events = readEvents(ctx);
    loaded = true;
    const emit = (p: EmitInput): Envelope => {
      const e = buildEvent(events[events.length - 1], ctx, { harness: ctx.harness, model: ctx.model, ...p });
      appendLine(ctx, e);
      events.push(e);
      return e;
    };
    const board = () => replay(events);
    const tx: Tx = {
      ctx, cfg, emit, board,
      endAttempt: (t, code, durationMs) => {
        emit({
          event: code, task_id: t.task_id, plan_id: t.plan_id, run_id: t.run_id, lineage_id: t.lineage_id, role: t.role,
          tier: t.tier, attempt: t.attempt, error_code: code,
          status: t.attempt >= MAX_ATTEMPTS ? "blocked_founder" : "queued",
          duration_ms: durationMs ?? null,
        });
      },
    };
    if (lock.recovered) emit({ event: "LOCK_RECOVERED", error_code: "LOCK_RECOVERED" });
    const current = board().state_version;
    if (ctx.expectVersion !== null && ctx.expectVersion !== current)
      throw new EfkError("STATE_VERSION_CONFLICT", `Board is at state_version ${current}, caller had ${ctx.expectVersion}.`, "Re-read the board and retry.");
    const ttlMs = cfg.budgets.claim_ttl_sec * 1000;
    for (const t of Object.values(board().tasks))
      if (t.status === "claimed" && t.claimed_at && ctx.now().getTime() - Date.parse(t.claimed_at) > ttlMs) tx.endAttempt(t, "CLAIM_EXPIRED");
    return fn(tx);
  } finally {
    if (loaded) writeFileSync(fpath(ctx, "board.json"), canonicalJson(replay(events)));
    lock.release();
  }
}

export function effectiveTier(cfg: Config, planTier: Tier, role: string, checkIds: readonly string[], artifacts: readonly string[]): Tier {
  let tier = planTier;
  for (const r of cfg.tiers.rules) {
    const m = r.match;
    const hit =
      (m.role !== undefined && m.role === role) ||
      (m.check !== undefined && checkIds.includes(m.check)) ||
      (m.artifact !== undefined && artifacts.some((a) => new Bun.Glob(m.artifact as string).match(a)));
    if (hit) tier = tierMax(tier, r.min_tier);
  }
  return tier;
}
