import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { EfkError } from "./errors";
import { fpath, type Ctx } from "./ctx";
import { scrubValue } from "./scrub";

export const TIERS = ["AUTO", "REVIEWED", "HUMAN", "FOUNDER"] as const;
export type Tier = (typeof TIERS)[number];

export const normalizeTier = (tier: Tier): Tier => (tier === "FOUNDER" ? "HUMAN" : tier);
export const STAGES = ["PLAN", "PRODUCE", "VERIFY", "RELEASE"] as const;
export type Stage = (typeof STAGES)[number];

export const EVENT_NAMES = [
  "plan_added", "plan_revised", "plan_approved", "plan_autonomy_revoked", "plan_rejected", "task_queued", "task_cancelled", "claimed", "submitted", "checkpoint_passed", "verified_pass",
  "verified_fail", "requeued", "reverify", "blocked_human", "blocked_founder", "blocked", "unblocked", "released", "release_rejected", "scored", "cancel_cleanup",
  "review_failed", "review_claimed", "TAMPER_DETECTED", "RESULT_INVALID", "CLAIM_EXPIRED", "LOCK_RECOVERED", "LOCK_FORCED", "conflict_rejected", "workflow_imported",
  "skill_proposed", "skill_approved", "skill_removed",
  "skill_referenced", "skill_unreferenced", "skill_audited", "role_prompt_approved", "plan_reviewed",
  "config_applied", "workflow_approved", "lesson_approved", "lesson_reverted",
] as const;
export type EventName = (typeof EVENT_NAMES)[number];

/** Events that do not move the board's state_version. */
const NON_MUTATING: readonly EventName[] = ["LOCK_RECOVERED", "LOCK_FORCED", "conflict_rejected", "workflow_imported", "scored", "cancel_cleanup"];

export type Actor = { kind: "human" | "agent"; id: string; session: string };

// harness/model identify the process that emitted the event.
export const STRING_FIELDS = [
  "plan_id", "task_id", "run_id", "lineage_id", "role", "stage", "tier", "status", "contract_sha256",
  "harness", "model", "gate_status", "error_code", "missing_capability", "artifacts_sha256",
] as const;
export const OPTIONAL_STRING_FIELDS = [
  "approved_via", "quote_sha256", "plan_body", "plan_sha256", "challenge_sha256", "quote", "op_id", "reason", "released_via",
  "workflow_id", "workflow_title", "workflow_source", "workflow_sha256", "workflow_body",
  "lesson_id", "lesson_sha256", "lesson_body",
  "skill_name", "skill_source", "skill_sha", "skill_dir_sha256", "skill_url", "skill_note", "skill_tier", "skill_audit_verdict",
  "prompt_sha256", "prompt_body", "usage_source", "scorer_id", "citation_sha256", "lease_expires_at",
  "author_model", "review_verdict", "reviewed_sha256", "reviewer_model",
  "config_sha256", "was", "cleanup",
] as const;
export const NUMBER_FIELDS = ["attempt", "duration_ms"] as const;
export const OPTIONAL_NUMBER_FIELDS = ["input_tokens", "output_tokens", "cost_usd", "blocker_count", "note_count", "cleanup_exit"] as const;
export const BOOLEAN_FIELDS = ["merged_externally", "head_matches", "flagged", "allow_unknown_author", "autonomous"] as const;
export const OBJECT_FIELDS = ["skill_files"] as const;
export const STRING_ARRAY_FIELDS = ["references", "skill_audit_reasons", "criteria"] as const;

export type Envelope = {
  ts: string;
  seq: number;
  event: EventName;
  state_version: number;
  v?: 2;
  actor?: Actor;
  parent_version?: number | null;
} &
  Record<(typeof STRING_FIELDS)[number], string | null> &
  Partial<Record<(typeof OPTIONAL_STRING_FIELDS)[number], string | null>> &
  Record<(typeof NUMBER_FIELDS)[number], number | null> &
  Partial<Record<(typeof OPTIONAL_NUMBER_FIELDS)[number], number | null>> &
  Partial<Record<(typeof BOOLEAN_FIELDS)[number], boolean | null>> &
  Partial<Record<(typeof OBJECT_FIELDS)[number], Record<string, string> | null>> &
  Partial<Record<(typeof STRING_ARRAY_FIELDS)[number], string[] | null>>;

export type EmitInput = { event: EventName } & Partial<Omit<Envelope, "ts" | "seq" | "state_version" | "event" | "v" | "actor">>;

export function buildEvent(prev: Envelope | undefined, ctx: Ctx, p: EmitInput): Envelope {
  const seq = (prev?.seq ?? 0) + 1;
  const event = p.event === "blocked_founder" ? "blocked_human" : p.event;
  const mutating = !NON_MUTATING.includes(event);
  const parentVersion = ctx.expectVersion ?? (prev?.state_version ?? 0);
  const base: Envelope = {
    ts: ctx.now().toISOString(), seq, event,
    state_version: mutating ? seq : (prev?.state_version ?? 0),
    v: 2,
    actor: ctx.actor,
    parent_version: parentVersion,
    op_id: ctx.opId,
    attempt: null, duration_ms: null,
    plan_id: null, task_id: null, run_id: null, lineage_id: null, role: null, stage: null, tier: null,
    status: null, contract_sha256: null, harness: null, model: null, gate_status: null,
    error_code: null, missing_capability: null, artifacts_sha256: null,
    approved_via: null, quote_sha256: null, plan_body: null, plan_sha256: null, challenge_sha256: null, quote: null, reason: null, released_via: null,
    workflow_id: null, workflow_title: null, workflow_source: null, workflow_sha256: null, workflow_body: null,
    skill_name: null, skill_source: null, skill_sha: null, skill_dir_sha256: null, skill_files: null,
    skill_url: null, skill_note: null, skill_tier: null, skill_audit_verdict: null,
    prompt_sha256: null, prompt_body: null, references: null,
    scorer_id: null, citation_sha256: null, lease_expires_at: null,
    author_model: null, review_verdict: null, reviewed_sha256: null, reviewer_model: null,
    config_sha256: null, was: null, cleanup: null,
    merged_externally: null, head_matches: null, flagged: null, allow_unknown_author: null, autonomous: null,
  };
  const merged = { ...base, ...p, event, ts: base.ts, seq, state_version: base.state_version, v: 2 as const, actor: ctx.actor, op_id: ctx.opId, parent_version: parentVersion } as Envelope;
  if (merged.tier === "FOUNDER") merged.tier = "HUMAN";
  if (merged.status === "blocked_founder") merged.status = "blocked_human";
  return scrubValue(merged);
}

/** Returns an error message, or null when the event is a valid envelope. */
export function validateEvent(e: unknown): string | null {
  if (typeof e !== "object" || e === null) return "not an object";
  const r = e as Record<string, unknown>;
  if (r.v !== 2) return "v";
  if (typeof r.actor !== "object" || r.actor === null) return "actor";
  const a = r.actor as Record<string, unknown>;
  if ((a.kind !== "human" && a.kind !== "agent") || typeof a.id !== "string" || typeof a.session !== "string") return "actor";
  if (typeof r.ts !== "string" || Number.isNaN(Date.parse(r.ts))) return "ts";
  if (!Number.isInteger(r.seq)) return "seq";
  if (!Number.isInteger(r.state_version)) return "state_version";
  if (typeof r.event !== "string" || !(EVENT_NAMES as readonly string[]).includes(r.event)) return "event";
  for (const f of STRING_FIELDS) if (!(f in r) || (r[f] !== null && typeof r[f] !== "string")) return f;
  for (const f of OPTIONAL_STRING_FIELDS) if (f in r && r[f] !== null && typeof r[f] !== "string") return f;
  for (const f of NUMBER_FIELDS) if (!(f in r) || (r[f] !== null && typeof r[f] !== "number")) return f;
  for (const f of OPTIONAL_NUMBER_FIELDS) if (f in r && r[f] !== null && (!Number.isFinite(r[f]) || Number(r[f]) < 0)) return f;
  if (!("op_id" in r) || (r.op_id !== null && typeof r.op_id !== "string")) return "op_id";
  if (!("parent_version" in r) || (r.parent_version !== null && typeof r.parent_version !== "number")) return "parent_version";
  for (const f of BOOLEAN_FIELDS) if (f in r && r[f] !== null && typeof r[f] !== "boolean") return f;
  for (const f of OBJECT_FIELDS) {
    if (!(f in r) || r[f] === null) continue;
    if (typeof r[f] !== "object" || Array.isArray(r[f])) return f;
    for (const v of Object.values(r[f] as Record<string, unknown>)) if (typeof v !== "string") return f;
  }
  for (const f of STRING_ARRAY_FIELDS) {
    if (!(f in r) || r[f] === null) continue;
    if (!Array.isArray(r[f]) || !(r[f] as unknown[]).every((x) => typeof x === "string")) return f;
  }
  return null;
}

export function validateEventV1(e: unknown): string | null {
  if (typeof e !== "object" || e === null) return "not an object";
  const r = e as Record<string, unknown>;
  if (typeof r.ts !== "string" || Number.isNaN(Date.parse(r.ts))) return "ts";
  if (!Number.isInteger(r.seq)) return "seq";
  if (!Number.isInteger(r.state_version)) return "state_version";
  if (typeof r.event !== "string" || !(EVENT_NAMES as readonly string[]).includes(r.event)) return "event";
  for (const f of STRING_FIELDS)
    if (!(f in r) || (r[f] !== null && typeof r[f] !== "string")) return f;
  for (const f of ["approved_via", "quote_sha256"] as const)
    if (f in r && r[f] !== null && typeof r[f] !== "string") return f;
  for (const f of ["attempt", "duration_ms"] as const)
    if (!(f in r) || (r[f] !== null && typeof r[f] !== "number")) return f;
  for (const f of BOOLEAN_FIELDS) if (f in r && r[f] !== null && typeof r[f] !== "boolean") return f;
  return null;
}

export function upcastV1Event(e: Record<string, unknown>, opId: string): Envelope {
  const out = {
    ...e,
    v: 2,
    actor: { kind: "agent", id: "unknown", session: "migrated" } as Actor,
    op_id: opId,
    parent_version: 0,
    plan_body: null,
    plan_sha256: null,
    challenge_sha256: null,
    quote: null,
    workflow_id: null,
    workflow_title: null,
    workflow_source: null,
    workflow_sha256: null,
    workflow_body: null,
    skill_name: null,
    skill_source: null,
    skill_sha: null,
    skill_dir_sha256: null,
    skill_files: null,
    skill_url: null,
    skill_note: null,
    skill_tier: null,
    skill_audit_verdict: null,
    skill_audit_reasons: null,
    prompt_sha256: null,
    prompt_body: null,
    references: null,
    scorer_id: null,
    citation_sha256: null,
    lease_expires_at: null,
    flagged: null,
    config_sha256: null,
    reason: null,
  } as Envelope;
  return out;
}

export function readEventsAt(file: string): Envelope[] {
  if (!existsSync(file)) return [];
  const out: Envelope[] = [];
  const lines = readFileSync(file, "utf8").split("\n");
  const name = basename(file);
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") continue;
    const corrupt = (why: string) =>
      new EfkError("EVENT_LOG_CORRUPT", `${name} line ${i + 1}: ${why}`,
        "Restore the event log from git history; all mutations are refused until it parses.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw corrupt("unparsable JSON");
    }
    const bad = validateEvent(parsed);
    let e: Envelope;
    if (!bad) {
      e = parsed as Envelope;
    } else {
      const v1Bad = validateEventV1(parsed);
      if (v1Bad) throw corrupt(`invalid field ${bad}`);
      e = upcastV1Event(parsed as Record<string, unknown>, `migrated-${(parsed as { seq: number }).seq}`);
    }
    const last = out[out.length - 1];
    if (last && e.seq <= last.seq) throw corrupt("seq not strictly increasing");
    out.push(e);
  }
  return out;
}

export function readEvents(ctx: Ctx): Envelope[] {
  return readEventsAt(fpath(ctx, "events.jsonl"));
}

export function appendLine(ctx: Ctx, e: Envelope): void {
  appendFileSync(fpath(ctx, "events.jsonl"), `${JSON.stringify(e)}\n`);
}
