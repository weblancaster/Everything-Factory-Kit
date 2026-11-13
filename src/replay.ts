import type { Envelope } from "./events";

export type TaskStatus =
  | "queued" | "claimed" | "submitted" | "verified_pass" | "verified_fail" | "released" | "blocked_human" | "blocked_founder" | "blocked" | "cancelled";

export type TaskState = {
  task_id: string; plan_id: string; role: string; lineage_id: string; status: TaskStatus; tier: string;
  attempt: number; attempt_base: number; run_id: string | null; contract_sha256: string | null; artifacts_sha256: string | null;
  claimed_at: string | null; review_lease_expires_at: string | null; queued_seq: number; queued_plan_sha256: string | null; last_error: string | null;
};

export type PlanState = {
  approved_at: string | null;
  approved_via: "chat" | "tty" | null;
  latest_sha256: string | null;
  approved_sha256: string | null;
  rejected_sha256: string | null;
  plan_body: string | null;
  challenge_sha256: string | null;
  quote: string | null;
  quote_sha256: string | null;
  autonomous: boolean;
  review_verdict: "pass" | "fail" | null;
  reviewed_sha256: string | null;
  reviewer_model: string | null;
  review_note_count: number;
};

export type RoleReference = { sha: string; url: string; note: string | null; tier: "official" | "skills.sh" | "community" };
export type RoleBoardEntry = {
  approved_sha256: string | null;
  approved_body: string | null;
  references: Record<string, RoleReference>;
};

export type WorkflowBoardEntry = {
  approved_sha256: string | null;
  approved_body: string | null;
  version: number;
};

export type LessonBoardEntry = {
  approved_sha256: string | null;
  approved_body: string | null;
  version: number;
  reverted: boolean;
};

export type Board = {
  state_version: number;
  plans: Record<string, PlanState>;
  tasks: Record<string, TaskState>;
  roles: Record<string, RoleBoardEntry>;
  workflows: Record<string, WorkflowBoardEntry>;
  lessons?: Record<string, Record<string, LessonBoardEntry>>;
};

const STATUSES: readonly string[] = [
  "queued", "claimed", "submitted", "verified_pass", "verified_fail", "released", "blocked_human", "blocked_founder", "blocked", "cancelled",
];

/** Pure fold: the board is nothing but a function of the event log. */
export function replay(events: readonly Envelope[]): Board {
  const board: Board = { state_version: 0, plans: {}, tasks: {}, roles: {}, workflows: {} };
  const roleEntry = (roleId: string): RoleBoardEntry => {
    const existing = board.roles[roleId];
    if (existing) return existing;
    const created: RoleBoardEntry = { approved_sha256: null, approved_body: null, references: {} };
    board.roles[roleId] = created;
    return created;
  };
  const lessonEntry = (roleId: string, lessonId: string): LessonBoardEntry => {
    const byRole = board.lessons ?? (board.lessons = {});
    const roleLessons = byRole[roleId] ?? (byRole[roleId] = {});
    const existing = roleLessons[lessonId];
    if (existing) return existing;
    const created: LessonBoardEntry = { approved_sha256: null, approved_body: null, version: 0, reverted: false };
    roleLessons[lessonId] = created;
    return created;
  };
  const defaultPlanState = (): PlanState => ({
    approved_at: null,
    approved_via: null,
    latest_sha256: null,
    approved_sha256: null,
    rejected_sha256: null,
    plan_body: null,
    challenge_sha256: null,
    quote: null,
    quote_sha256: null,
    autonomous: false,
    review_verdict: null,
    reviewed_sha256: null,
    reviewer_model: null,
    review_note_count: 0,
  });
  for (const e of events) {
    board.state_version = e.state_version;
    if ((e.event === "plan_added" || e.event === "plan_revised") && e.plan_id) {
      const prev = board.plans[e.plan_id] ?? defaultPlanState();
      board.plans[e.plan_id] = {
        ...prev,
        latest_sha256: e.plan_sha256 ?? prev.latest_sha256,
        plan_body: e.plan_body ?? prev.plan_body,
        review_verdict: null,
        reviewed_sha256: null,
        reviewer_model: null,
        review_note_count: 0,
      };
    }
    if (e.event === "plan_approved" && e.plan_id) {
      const via = e.approved_via === "chat" || e.approved_via === "tty" ? e.approved_via : null;
      const prev = board.plans[e.plan_id] ?? defaultPlanState();
      board.plans[e.plan_id] = {
        ...prev,
        approved_at: e.ts,
        approved_via: via,
        approved_sha256: e.plan_sha256 ?? prev.approved_sha256,
        challenge_sha256: e.challenge_sha256 ?? null,
        quote: e.quote ?? null,
        quote_sha256: e.quote_sha256 ?? null,
        autonomous: e.autonomous === true,
      };
    }
    if (e.event === "plan_autonomy_revoked" && e.plan_id) {
      const prev = board.plans[e.plan_id] ?? defaultPlanState();
      board.plans[e.plan_id] = {
        ...prev,
        autonomous: false,
      };
    }
    if (e.event === "plan_rejected" && e.plan_id) {
      const prev = board.plans[e.plan_id] ?? defaultPlanState();
      board.plans[e.plan_id] = {
        ...prev,
        rejected_sha256: e.plan_sha256 ?? prev.latest_sha256,
      };
    }
    if (e.event === "plan_reviewed" && e.plan_id) {
      const prev = board.plans[e.plan_id] ?? defaultPlanState();
      board.plans[e.plan_id] = {
        ...prev,
        review_verdict: e.review_verdict === "pass" || e.review_verdict === "fail" ? e.review_verdict : prev.review_verdict,
        reviewed_sha256: e.reviewed_sha256 ?? prev.reviewed_sha256,
        reviewer_model: e.reviewer_model ?? e.model ?? prev.reviewer_model,
        review_note_count: typeof e.note_count === "number" ? e.note_count : prev.review_note_count,
      };
    }
    if (e.event === "skill_referenced" && e.role && e.skill_source && e.skill_sha && e.skill_url) {
      const entry = roleEntry(e.role);
      const tier = e.skill_tier === "official" || e.skill_tier === "skills.sh" || e.skill_tier === "community" ? e.skill_tier : "community";
      entry.references[e.skill_source] = { sha: e.skill_sha, url: e.skill_url, note: e.skill_note ?? null, tier };
    }
    if (e.event === "skill_unreferenced" && e.role && e.skill_source) {
      const entry = roleEntry(e.role);
      delete entry.references[e.skill_source];
      if (!entry.approved_sha256 && Object.keys(entry.references).length === 0) delete board.roles[e.role];
    }
    if (e.event === "role_prompt_approved" && e.role) {
      const entry = roleEntry(e.role);
      const prevRefs = entry.references;
      entry.approved_sha256 = e.prompt_sha256 ?? null;
      entry.approved_body = e.prompt_body ?? null;
      entry.references = {};
      for (const ref of e.references ?? []) {
        const idx = ref.lastIndexOf("@");
        if (idx <= 0) continue;
        const source = ref.slice(0, idx);
        const sha = ref.slice(idx + 1);
        if (!source || !sha) continue;
        const prev = prevRefs[source];
        entry.references[source] = { sha, url: prev?.url ?? "", note: prev?.note ?? null, tier: prev?.tier ?? "community" };
      }
      for (const [source, ref] of Object.entries(entry.references)) {
        if (ref.url) continue;
        const slash = source.split("/").slice(0, 2).join("/");
        const dir = source.split("/").slice(2).join("/");
        ref.url = `https://github.com/${slash}/tree/${ref.sha}${dir ? `/${dir}` : ""}`;
      }
    }
    if (e.event === "workflow_approved" && (e.workflow_id || e.workflow_title)) {
      const id = e.workflow_id ?? e.workflow_title ?? "";
      if (id) {
        const prev = board.workflows[id];
        const prevVersion = prev?.version ?? 0;
        board.workflows[id] = {
          approved_sha256: e.workflow_sha256 ?? prev?.approved_sha256 ?? null,
          approved_body: e.workflow_body ?? e.prompt_body ?? prev?.approved_body ?? null,
          version: prevVersion + 1,
        };
      }
    }
    if (e.event === "lesson_approved" && e.role && e.lesson_id) {
      const prev = lessonEntry(e.role, e.lesson_id);
      const prevVersion = prev.version;
      const byRole = board.lessons!;
      byRole[e.role]![e.lesson_id] = {
        approved_sha256: e.lesson_sha256 ?? prev.approved_sha256,
        approved_body: e.lesson_body ?? prev.approved_body,
        version: prevVersion + 1,
        reverted: false,
      };
    }
    if (e.event === "lesson_reverted" && e.role && e.lesson_id) {
      const prev = lessonEntry(e.role, e.lesson_id);
      const byRole = board.lessons!;
      byRole[e.role]![e.lesson_id] = {
        approved_sha256: prev.approved_sha256,
        approved_body: prev.approved_body,
        version: prev.version,
        reverted: true,
      };
    }

    if (!e.task_id) continue;
    if (e.event === "task_queued") {
      const prev = board.tasks[e.task_id];
      const requeuedFromBlockedHuman = (prev?.status === "blocked_founder" || prev?.status === "blocked_human") && prev.queued_plan_sha256 !== (e.plan_sha256 ?? null);
      board.tasks[e.task_id] = {
        task_id: e.task_id, plan_id: e.plan_id ?? prev?.plan_id ?? "", role: e.role ?? prev?.role ?? "", lineage_id: e.lineage_id ?? prev?.lineage_id ?? e.task_id,
        status: "queued", tier: e.tier ?? prev?.tier ?? "AUTO", attempt: prev?.attempt ?? 0, attempt_base: requeuedFromBlockedHuman ? (prev?.attempt ?? 0) : (prev?.attempt_base ?? 0), run_id: prev?.run_id ?? null,
        contract_sha256: prev?.contract_sha256 ?? null,
        artifacts_sha256: prev?.artifacts_sha256 ?? null,
        claimed_at: null,
        review_lease_expires_at: null,
        queued_seq: e.seq,
        queued_plan_sha256: e.plan_sha256 ?? prev?.queued_plan_sha256 ?? null,
        last_error: null,
      };
      continue;
    }
    const t = board.tasks[e.task_id];
    if (!t) continue;
    if (t.status === "cancelled" && e.event !== "task_cancelled") continue;
    const prevStatus = t.status;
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
    if (e.event === "review_claimed") t.review_lease_expires_at = e.lease_expires_at ?? null;
    if (e.status === "queued") t.queued_seq = e.seq;
    if (e.plan_sha256) t.queued_plan_sha256 = e.plan_sha256;
    if (["checkpoint_passed", "verified_pass", "verified_fail", "review_failed", "requeued", "blocked", "blocked_human", "blocked_founder", "reverify"].includes(e.event)) {
      t.review_lease_expires_at = null;
    }
    if (e.event === "checkpoint_passed") {
      t.attempt_base = t.attempt;
    }
    if (e.event === "requeued" && (e.error_code === "MERGE_CONFLICT" || e.error_code === "BASELINE_RED")) {
      t.attempt_base = t.attempt;
    }
    if (e.event === "unblocked" && (prevStatus === "blocked_founder" || prevStatus === "blocked_human") && t.status === "queued") {
      t.attempt_base = t.attempt;
      t.last_error = null;
    }
    if (e.event === "task_cancelled") t.status = "cancelled";
  }
  for (const [roleId, entry] of Object.entries(board.roles)) {
    if (entry.approved_sha256 || Object.keys(entry.references).length > 0) continue;
    delete board.roles[roleId];
  }
  if (board.lessons) {
    for (const [roleId, lessons] of Object.entries(board.lessons)) {
      if (Object.keys(lessons).length > 0) continue;
      delete board.lessons[roleId];
    }
    if (Object.keys(board.lessons).length === 0) delete board.lessons;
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
