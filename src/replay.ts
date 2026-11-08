import type { Envelope } from "./events";

export type TaskStatus =
  | "queued" | "claimed" | "submitted" | "verified_pass" | "verified_fail" | "released" | "blocked_founder" | "blocked";

export type TaskState = {
  task_id: string; plan_id: string; role: string; lineage_id: string; status: TaskStatus; tier: string;
  attempt: number; run_id: string | null; contract_sha256: string | null; artifacts_sha256: string | null;
  claimed_at: string | null; queued_seq: number; last_error: string | null;
};
export type Board = {
  state_version: number;
  plans: Record<string, { approved_at: string | null; approved_via: "chat" | "tty" | null }>;
  tasks: Record<string, TaskState>;
};

const STATUSES: readonly string[] = [
  "queued", "claimed", "submitted", "verified_pass", "verified_fail", "released", "blocked_founder", "blocked",
];

/** Pure fold: the board is nothing but a function of the event log. */
export function replay(events: readonly Envelope[]): Board {
  const board: Board = { state_version: 0, plans: {}, tasks: {} };
  for (const e of events) {
    board.state_version = e.state_version;
    if (e.event === "plan_added" && e.plan_id) board.plans[e.plan_id] = { approved_at: null, approved_via: null };
    if (e.event === "plan_approved" && e.plan_id) {
      const via = e.approved_via === "chat" || e.approved_via === "tty" ? e.approved_via : null;
      board.plans[e.plan_id] = { approved_at: e.ts, approved_via: via };
    }
    if (!e.task_id) continue;
    if (e.event === "task_queued") {
      board.tasks[e.task_id] = {
        task_id: e.task_id, plan_id: e.plan_id ?? "", role: e.role ?? "", lineage_id: e.lineage_id ?? e.task_id,
        status: "queued", tier: e.tier ?? "AUTO", attempt: 0, run_id: null, contract_sha256: null,
        artifacts_sha256: null, claimed_at: null, queued_seq: e.seq, last_error: null,
      };
      continue;
    }
    const t = board.tasks[e.task_id];
    if (!t) continue;
    if (e.tier) t.tier = e.tier;
    if (e.attempt !== null) t.attempt = e.attempt;
    if (e.run_id) t.run_id = e.run_id;
    if (e.status && STATUSES.includes(e.status)) t.status = e.status as TaskStatus;
    if (e.error_code) t.last_error = e.error_code;
    if (e.event === "claimed") {
      t.claimed_at = e.ts;
      t.contract_sha256 = e.contract_sha256;
      t.last_error = null;
    }
    if (e.event === "submitted") t.artifacts_sha256 = e.artifacts_sha256;
    if (e.status === "queued") t.queued_seq = e.seq;
  }
  return board;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (typeof v === "object" && v !== null) {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) o[k] = sortKeys((v as Record<string, unknown>)[k]);
    return o;
  }
  return v;
}

/** Sorted keys, 2-space indent, trailing newline. */
export const canonicalJson = (v: unknown): string => `${JSON.stringify(sortKeys(v), null, 2)}\n`;
