import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { EfkError } from "./errors";
import { fpath, type Ctx } from "./ctx";
import { scrubValue } from "./scrub";

export const TIERS = ["AUTO", "REVIEWED", "FOUNDER"] as const;
export type Tier = (typeof TIERS)[number];
export const STAGES = ["PLAN", "PRODUCE", "VERIFY", "RELEASE"] as const;
export type Stage = (typeof STAGES)[number];

export const EVENT_NAMES = [
  "plan_added", "plan_approved", "task_queued", "claimed", "submitted", "verified_pass",
  "verified_fail", "requeued", "reverify", "blocked_founder", "blocked", "released",
  "review_failed", "TAMPER_DETECTED", "RESULT_INVALID", "CLAIM_EXPIRED", "LOCK_RECOVERED",
] as const;
export type EventName = (typeof EVENT_NAMES)[number];

/** Events that do not move the board's state_version. */
const NON_MUTATING: readonly EventName[] = ["LOCK_RECOVERED"];

// harness/model identify the process that emitted the event.
export const STRING_FIELDS = [
  "plan_id", "task_id", "run_id", "lineage_id", "role", "stage", "tier", "status", "contract_sha256",
  "harness", "model", "gate_status", "error_code", "missing_capability", "artifacts_sha256",
] as const;
export const OPTIONAL_STRING_FIELDS = ["approved_via", "quote_sha256"] as const;
export const NUMBER_FIELDS = ["attempt", "duration_ms"] as const;
export const BOOLEAN_FIELDS = ["merged_externally", "head_matches"] as const;

export type Envelope = {
  ts: string;
  seq: number;
  event: EventName;
  state_version: number;
} &
  Record<(typeof STRING_FIELDS)[number], string | null> &
  Partial<Record<(typeof OPTIONAL_STRING_FIELDS)[number], string | null>> &
  Record<(typeof NUMBER_FIELDS)[number], number | null> &
  Partial<Record<(typeof BOOLEAN_FIELDS)[number], boolean | null>>;

export type EmitInput = { event: EventName } & Partial<Omit<Envelope, "ts" | "seq" | "state_version" | "event">>;

export function buildEvent(prev: Envelope | undefined, ctx: Ctx, p: EmitInput): Envelope {
  const seq = (prev?.seq ?? 0) + 1;
  const mutating = !NON_MUTATING.includes(p.event);
  const base: Envelope = {
    ts: ctx.now().toISOString(), seq, event: p.event,
    state_version: mutating ? seq : (prev?.state_version ?? 0),
    attempt: null, duration_ms: null,
    plan_id: null, task_id: null, run_id: null, lineage_id: null, role: null, stage: null, tier: null,
    status: null, contract_sha256: null, harness: null, model: null, gate_status: null,
    error_code: null, missing_capability: null, artifacts_sha256: null,
    approved_via: null, quote_sha256: null,
    merged_externally: null, head_matches: null,
  };
  return scrubValue({ ...base, ...p, ts: base.ts, seq, state_version: base.state_version });
}

/** Returns an error message, or null when the event is a valid envelope. */
export function validateEvent(e: unknown): string | null {
  if (typeof e !== "object" || e === null) return "not an object";
  const r = e as Record<string, unknown>;
  if (typeof r.ts !== "string" || Number.isNaN(Date.parse(r.ts))) return "ts";
  if (!Number.isInteger(r.seq)) return "seq";
  if (!Number.isInteger(r.state_version)) return "state_version";
  if (typeof r.event !== "string" || !(EVENT_NAMES as readonly string[]).includes(r.event)) return "event";
  for (const f of STRING_FIELDS) if (!(f in r) || (r[f] !== null && typeof r[f] !== "string")) return f;
  for (const f of OPTIONAL_STRING_FIELDS) if (f in r && r[f] !== null && typeof r[f] !== "string") return f;
  for (const f of NUMBER_FIELDS) if (!(f in r) || (r[f] !== null && typeof r[f] !== "number")) return f;
  for (const f of BOOLEAN_FIELDS) if (f in r && r[f] !== null && typeof r[f] !== "boolean") return f;
  return null;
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
    if (bad) throw corrupt(`invalid field ${bad}`);
    const e = parsed as Envelope;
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
