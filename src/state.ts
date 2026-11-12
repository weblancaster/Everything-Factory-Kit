import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { EfkError } from "./errors";
import { fpath, type Ctx } from "./ctx";
import { loadConfig, tierMax, type Config } from "./config";
import { appendLine, buildEvent, normalizeTier, readEvents, type EmitInput, type Envelope, type Tier } from "./events";
import { acquireLock } from "./lock";
import { canonicalJson, replay, type Board, type TaskState } from "./replay";
import { sha256 } from "./hash";
import type { Usage } from "./usage";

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

export function readFormatVersion(ctx: Ctx): 1 | 2 | 3 {
  const p = fpath(ctx, "format");
  if (existsSync(p)) {
    const v = readFileSync(p, "utf8").trim();
    if (v === "3") return 3;
    return v === "2" ? 2 : 1;
  }
  const log = fpath(ctx, "events.jsonl");
  if (!existsSync(log)) return 3;
  return readFileSync(log, "utf8").trim() === "" ? 3 : 1;
}

export function needsMigrate(ctx: Ctx): boolean {
  return readFormatVersion(ctx) !== 3;
}

/** Throws if the plan is unapproved or edited since approval. */
export function assertPlanIntact(ctx: Ctx, planId: string): void {
  const p = replay(readEvents(ctx)).plans[planId];
  if (!p || !p.approved_sha256) throw new EfkError("PLAN_NOT_APPROVED", `Plan ${planId} is not approved.`, `Run \`efk approve ${planId}\`.`);
  if (p.latest_sha256 !== p.approved_sha256)
    throw new EfkError("PLAN_CHANGED_SINCE_APPROVAL", `Plan ${planId} changed after approval.`, `Review the edit, then re-run \`efk approve ${planId}\`.`);
  if (existsSync(planPath(ctx, planId)) && p.latest_sha256 && sha256(readFileSync(planPath(ctx, planId), "utf8")) !== p.latest_sha256)
    throw new EfkError("PLAN_CHANGED_SINCE_APPROVAL", `Plan ${planId} changed after approval.`, `Review the edit, then re-run \`efk approve ${planId}\`.`);
}

export type Tx = {
  ctx: Ctx;
  cfg: Config;
  emit: (p: EmitInput) => Envelope;
  board: () => Board;
  /** Ends the current attempt: back to queued, or blocked_human/blocked_founder once the lineage has used 2 attempts. */
  endAttempt: (t: TaskState, code: "TAMPER_DETECTED" | "RESULT_INVALID" | "CLAIM_EXPIRED", durationMs?: number, usage?: Usage | null) => void;
};

const MAX_ATTEMPTS = 2;

type MutateOptions<T> = { onDuplicate?: (events: Envelope[], board: Board) => T; allowV1?: boolean };

function withDuplicate<T>(v: T): T {
  if (typeof v === "object" && v !== null && !Array.isArray(v)) return { ...(v as Record<string, unknown>), duplicate: true } as T;
  return { ok: true, duplicate: true } as T;
}

function syncDerivedViews(ctx: Ctx, board: Board): void {
  const approvals: Approval[] = [];
  mkdirSync(fpath(ctx, "plans"), { recursive: true });
  for (const [id, p] of Object.entries(board.plans)) {
    if (p.plan_body) writeFileSync(planPath(ctx, id), p.plan_body);
    if (p.approved_sha256 && p.approved_at) {
      approvals.push({
        plan_id: id,
        plan_sha256: p.approved_sha256,
        approved_at: p.approved_at,
        challenge_sha256: p.challenge_sha256,
        approved_via: p.approved_via ?? undefined,
        quote: p.quote ?? undefined,
      });
    }
  }
  const approvalsPath = fpath(ctx, "approvals.json");
  if (approvals.length === 0) {
    if (existsSync(approvalsPath)) {
      try {
        unlinkSync(approvalsPath);
      } catch {
        /* noop */
      }
    }
  } else {
    writeApprovals(ctx, approvals);
  }
}

/** Every state change goes through here: lock, corruption check, version check, claim-expiry sweep, board rewrite. */
export function mutate<T>(ctx: Ctx, fn: (tx: Tx) => T, opts: MutateOptions<T> = {}): T {
  if (!opts.allowV1 && needsMigrate(ctx))
    throw new EfkError("LOG_NEEDS_MIGRATE", "This log is v1.", "Run `efk migrate` before mutating commands.");

  const cfg = loadConfig(ctx);
  const lock = acquireLock(ctx);
  let events: Envelope[] = [];
  let loaded = false;
  try {
    events = readEvents(ctx);
    loaded = true;

    const dupeBoard = replay(events);
    if (opts.onDuplicate && ctx.opId && events.some((e) => e.op_id === ctx.opId && e.event !== "conflict_rejected"))
      return withDuplicate(opts.onDuplicate(events, dupeBoard));

    const emit = (p: EmitInput): Envelope => {
      const e = buildEvent(events[events.length - 1], ctx, { harness: ctx.harness, model: ctx.model, ...p });
      appendLine(ctx, e);
      events.push(e);
      return e;
    };
    const board = () => replay(events);
    const tx: Tx = {
      ctx, cfg, emit, board,
      endAttempt: (t, code, durationMs, usage) => {
        emit({
          event: code, task_id: t.task_id, plan_id: t.plan_id, run_id: t.run_id, lineage_id: t.lineage_id, role: t.role,
          tier: t.tier, attempt: t.attempt, error_code: code,
          status: t.attempt - t.attempt_base >= MAX_ATTEMPTS ? (normalizeTier(t.tier as Tier) === "HUMAN" ? "blocked_human" : "blocked_founder") : "queued",
          duration_ms: durationMs ?? null,
          ...(usage ? {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cost_usd: usage.cost_usd,
            usage_source: usage.source,
          } : {}),
        });
      },
    };
    if (lock.recovered) emit({ event: "LOCK_RECOVERED", error_code: "LOCK_RECOVERED" });
    const current = board().state_version;
    if (ctx.expectVersion !== null && ctx.expectVersion !== current) {
      emit({ event: "conflict_rejected", error_code: "STATE_VERSION_CONFLICT" });
      throw new EfkError("STATE_VERSION_CONFLICT", `Board is at state_version ${current}, caller had ${ctx.expectVersion}.`, "Re-read the board and retry.");
    }
    const ttlMs = cfg.budgets.claim_ttl_sec * 1000;
    for (const t of Object.values(board().tasks))
      if (t.status === "claimed" && t.claimed_at && ctx.now().getTime() - Date.parse(t.claimed_at) > ttlMs) tx.endAttempt(t, "CLAIM_EXPIRED");
    return fn(tx);
  } finally {
    if (loaded) {
      const b = replay(events);
      writeFileSync(fpath(ctx, "board.json"), canonicalJson(b));
      syncDerivedViews(ctx, b);
      writeFileSync(fpath(ctx, "format"), "3\n");
    }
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
  return normalizeTier(tier);
}
