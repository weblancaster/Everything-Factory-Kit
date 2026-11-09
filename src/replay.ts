import type { Envelope } from "./events";

export type TaskStatus =
  | "queued" | "claimed" | "submitted" | "verified_pass" | "verified_fail" | "released" | "blocked_founder" | "blocked" | "cancelled";

export type TaskState = {
  task_id: string; plan_id: string; role: string; lineage_id: string; status: TaskStatus; tier: string;
  attempt: number; attempt_base: number; run_id: string | null; contract_sha256: string | null; artifacts_sha256: string | null;
  claimed_at: string | null; queued_seq: number; queued_plan_sha256: string | null; last_error: string | null;
};

export type PlanState = {
  approved_at: string | null;
  approved_via: "chat" | "tty" | null;
  latest_sha256: string | null;
  approved_sha256: string | null;
  plan_body: string | null;
  challenge_sha256: string | null;
  quote: string | null;
};

export type RoleReference = { sha: string; url: string; note: string | null };
export type RoleState = {
  approved_sha256: string | null;
  approved_body: string | null;
  references: Record<string, RoleReference>;
};

export type Board = {
  state_version: number;
  plans: Record<string, PlanState>;
  tasks: Record<string, TaskState>;
  roles: Record<string, RoleState>;
};

const STATUSES: readonly string[] = [
  "queued", "claimed", "submitted", "verified_pass", "verified_fail", "released", "blocked_founder", "blocked", "cancelled",
];

/** Pure fold: the board is nothing but a function of the event log. */
export function replay(events: readonly Envelope[]): Board {
  const board: Board = { state_version: 0, plans: {}, tasks: {}, roles: {} };
  for (const e of events) {
    board.state_version = e.state_version;
    if ((e.event === "plan_added" || e.event === "plan_revised") && e.plan_id) {
      const prev = board.plans[e.plan_id] ?? {
        approved_at: null,
        approved_via: null,
        latest_sha256: null,
        approved_sha256: null,
        plan_body: null,
        challenge_sha256: null,
        quote: null,
      };
      board.plans[e.plan_id] = {
        ...prev,
        latest_sha256: e.plan_sha256 ?? prev.latest_sha256,
        plan_body: e.plan_body ?? prev.plan_body,
      };
    }
    if (e.event === "plan_approved" && e.plan_id) {
      const via = e.approved_via === "chat" || e.approved_via === "tty" ? e.approved_via : null;
      const prev = board.plans[e.plan_id] ?? {
        approved_at: null,
        approved_via: null,
        latest_sha256: null,
        approved_sha256: null,
        plan_body: null,
        challenge_sha256: null,
        quote: null,
      };
      board.plans[e.plan_id] = {
        ...prev,
        approved_at: e.ts,
        approved_via: via,
        approved_sha256: e.plan_sha256 ?? prev.approved_sha256,
        challenge_sha256: e.challenge_sha256 ?? null,
        quote: e.quote ?? null,
      };
    }

    if (e.event === "skill_referenced" && e.role && e.skill_source && e.skill_sha && e.skill_url) {
      const prev = board.roles[e.role] ?? { approved_sha256: null, approved_body: null, references: {} };
      board.roles[e.role] = {
        ...prev,
        references: {
          ...prev.references,
          [e.skill_source]: {
            sha: e.skill_sha,
            url: e.skill_url,
            note: e.skill_note ?? null,
          },
        },
      };
    }
    if (e.event === "skill_unreferenced" && e.role && e.skill_source) {
      const prev = board.roles[e.role];
      if (prev) {
        const nextRefs = { ...prev.references };
        delete nextRefs[e.skill_source];
        if (Object.keys(nextRefs).length === 0 && !prev.approved_sha256) delete board.roles[e.role];
        else board.roles[e.role] = { ...prev, references: nextRefs };
      }
    }
    if (e.event === "role_prompt_approved" && e.role && e.prompt_sha256 && e.prompt_body !== undefined) {
      const prev = board.roles[e.role] ?? { approved_sha256: null, approved_body: null, references: {} };
      board.roles[e.role] = {
        ...prev,
        approved_sha256: e.prompt_sha256,
        approved_body: e.prompt_body,
      };
    }

    if (!e.task_id) continue;
    if (e.event === "task_queued") {
      const prev = board.tasks[e.task_id];
      const requeuedFromBlockedFounder = prev?.status === "blocked_founder" && prev.queued_plan_sha256 !== (e.plan_sha256 ?? null);
      board.tasks[e.task_id] = {
        task_id: e.task_id, plan_id: e.plan_id ?? prev?.plan_id ?? "", role: e.role ?? prev?.role ?? "", lineage_id: e.lineage_id ?? prev?.lineage_id ?? e.task_id,
        status: "queued", tier: e.tier ?? prev?.tier ?? "AUTO", attempt: prev?.attempt ?? 0, attempt_base: requeuedFromBlockedFounder ? (prev?.attempt ?? 0) : (prev?.attempt_base ?? 0), run_id: prev?.run_id ?? null,
        contract_sha256: prev?.contract_sha256 ?? null,
        artifacts_sha256: prev?.artifacts_sha256 ?? null, claimed_at: null, queued_seq: e.seq, queued_plan_sha256: e.plan_sha256 ?? prev?.queued_plan_sha256 ?? null, last_error: null,
      };
      continue;
    }
    const t = board.tasks[e.task_id];
    if (!t) continue;
    if (e.tier) t.tier = e.tier;
    if (e.role) t.role = e.role;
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
    if (e.plan_sha256) t.queued_plan_sha256 = e.plan_sha256;
    if (e.event === "task_cancelled") t.status = "cancelled";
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
