import type { Config } from "../config";
import type { Envelope, EventName, Stage } from "../events";
import { STAGES } from "../events";
import { replay, type TaskStatus } from "../replay";

export type GateId = "approve_plan" | "founder_release";
export type TokenPos =
  | { at: "stage_inbox"; stage: Stage }
  | { at: "role"; role: string }
  | { at: "gate"; gate: GateId }
  | { at: "shipped" };

export type Token = {
  task_id: string;
  plan_id: string;
  status: TaskStatus | "awaiting_approval";
  pos: TokenPos;
  attempt: number;
  tier: string;
  since: string;
  error_code: string | null;
  harness: string | null;
  model: string | null;
};

export type View = {
  factory: string;
  seq: number;
  state_version: number;
  last_event_ts: string | null;
  reset: boolean;
  stages: { id: Stage; roles: { id: string; adapter: string | null; model: string | null }[] }[];
  gates: { id: GateId; waiting: string[] }[];
  tokens: Token[];
  now: { task_id: string; run_id: string | null; role: string; since: string; stuck: boolean }[];
  needs_you: { kind: "approve_plan" | "founder_release" | "attention"; id: string; command: string; since: string }[];
  timeline: { seq: number; ts: string; label: string; event: EventName; task_id: string | null }[];
  stats: { shipped: number; median_build_ms: number | null; median_verify_ms: number | null; first_pass_rate: number | null };
};

type TaskMeta = {
  since: string;
  role: string | null;
  attempt: number;
  tier: string;
  run_id: string | null;
  error_code: string | null;
  harness: string | null;
  model: string | null;
};

const LABELS: Record<EventName, (e: Envelope) => string> = {
  plan_added: (e) => `Plan ${e.plan_id ?? "(unknown)"} added`,
  plan_approved: (e) => `Plan ${e.plan_id ?? "(unknown)"} approved`,
  task_queued: (e) => `${e.task_id ?? "(task)"} queued for ${e.role ?? "worker"}`,
  claimed: (e) => `${e.role ?? "worker"} picked up ${e.task_id ?? "(task)"} (attempt ${e.attempt ?? 0})`,
  submitted: (e) => `${e.task_id ?? "(task)"} submitted`,
  verified_pass: (e) => `${e.task_id ?? "(task)"} verified pass`,
  verified_fail: (e) => `${e.task_id ?? "(task)"} verified fail`,
  requeued: (e) => `${e.task_id ?? "(task)"} requeued as ${e.status ?? "queued"}`,
  reverify: (e) => `${e.task_id ?? "(task)"} queued for reverify`,
  blocked_founder: (e) => `${e.task_id ?? "(task)"} waiting on founder`,
  blocked: (e) => `${e.task_id ?? "(task)"} blocked${e.error_code ? ` (${e.error_code})` : ""}`,
  released: (e) => `${e.task_id ?? "(task)"} released`,
  review_failed: (e) => `Review failed for ${e.task_id ?? "(task)"}${e.error_code ? ` (${e.error_code})` : ""}`,
  TAMPER_DETECTED: (e) => `${e.task_id ?? "(task)"} tamper detected`,
  RESULT_INVALID: (e) => `${e.task_id ?? "(task)"} invalid result`,
  CLAIM_EXPIRED: (e) => `${e.task_id ?? "(task)"} claim expired`,
  LOCK_RECOVERED: () => "Lock recovered",
};

const median = (vals: number[]): number | null => {
  if (vals.length === 0) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const a = sorted[mid - 1];
  const b = sorted[mid];
  if (a === undefined || b === undefined) return null;
  return (a + b) / 2;
};

const posFromStatus = (status: TaskStatus, role: string | null, verifyRole: string | null): TokenPos => {
  switch (status) {
    case "queued":
      return { at: "stage_inbox", stage: "PRODUCE" };
    case "claimed":
      return { at: "role", role: role ?? "unknown" };
    case "submitted":
      return { at: "role", role: verifyRole ?? "unknown" };
    case "verified_pass":
      return { at: "stage_inbox", stage: "RELEASE" };
    case "verified_fail":
      return { at: "stage_inbox", stage: "PRODUCE" };
    case "blocked_founder":
      return { at: "gate", gate: "founder_release" };
    case "blocked":
      return { at: "role", role: role ?? "unknown" };
    case "released":
      return { at: "shipped" };
  }
};

export function buildView(cfg: Config, events: readonly Envelope[], uptoSeq?: number, now = new Date()): View {
  const upto = uptoSeq ?? Number.POSITIVE_INFINITY;
  const picked = events.filter((e) => e.seq <= upto);
  const board = replay(picked);

  const stages = STAGES.map((stage) => ({
    id: stage,
    roles: cfg.roles
      .filter((r) => r.stage === stage)
      .map((r) => ({ id: r.id, adapter: r.adapter ?? null, model: (r.adapter ? cfg.adapters[r.adapter]?.model : null) ?? null })),
  }));

  const verifyRole = cfg.roles.find((r) => r.stage === "VERIFY")?.id ?? null;

  const planAdded = new Map<string, Envelope>();
  const planApproved = new Set<string>();
  const taskMeta = new Map<string, TaskMeta>();
  const claimedAt = new Map<string, number>();
  const claimedAtByTask = new Map<string, number>();
  const submittedAt = new Map<string, number>();
  const buildDurations: number[] = [];
  const verifyDurations: number[] = [];
  const verifiedSeen = new Set<string>();
  const firstPass = new Set<string>();
  const releasedTasks = new Set<string>();

  for (const e of picked) {
    if (e.event === "plan_added" && e.plan_id) planAdded.set(e.plan_id, e);
    if (e.event === "plan_approved" && e.plan_id) planApproved.add(e.plan_id);

    if (!e.task_id) continue;

    const prev = taskMeta.get(e.task_id);
    const attempt = e.attempt ?? prev?.attempt ?? 0;
    const tier = e.tier ?? prev?.tier ?? "AUTO";
    const meta: TaskMeta = {
      since: e.ts,
      role: e.role ?? prev?.role ?? null,
      attempt,
      tier,
      run_id: e.run_id ?? prev?.run_id ?? null,
      error_code: e.error_code ?? prev?.error_code ?? null,
      harness: e.harness ?? prev?.harness ?? null,
      model: e.model ?? prev?.model ?? null,
    };
    taskMeta.set(e.task_id, meta);

    if (e.event === "claimed") {
      const claimedTs = Date.parse(e.ts);
      if (e.run_id) claimedAt.set(e.run_id, claimedTs);
      claimedAtByTask.set(e.task_id, claimedTs);
    }
    if (e.event === "submitted" && e.run_id) {
      submittedAt.set(e.run_id, Date.parse(e.ts));
      const c = claimedAt.get(e.run_id);
      if (c !== undefined) buildDurations.push(Date.parse(e.ts) - c);
    }
    if ((e.event === "verified_pass" || e.event === "verified_fail") && e.run_id) {
      const s = submittedAt.get(e.run_id);
      if (s !== undefined) verifyDurations.push(Date.parse(e.ts) - s);
      verifiedSeen.add(e.task_id);
      if (e.event === "verified_pass" && (e.attempt ?? 0) === 1) firstPass.add(e.task_id);
    }
    if (e.event === "released") releasedTasks.add(e.task_id);
  }

  const releaseTier = new Set(["FOUNDER", "REVIEWED"]);
  const runPathHelp = (runId: string, errorCode: string | null) =>
    `See .factory/runs/${runId}/ — re-plan or resume${errorCode ? ` (${errorCode})` : ""}`;

  const tokens: Token[] = [];

  for (const [planId, e] of planAdded.entries()) {
    if (planApproved.has(planId)) continue;
    tokens.push({
      task_id: `plan:${planId}`,
      plan_id: planId,
      status: "awaiting_approval",
      pos: { at: "gate", gate: "approve_plan" },
      attempt: 0,
      tier: e.tier ?? "AUTO",
      since: e.ts,
      error_code: null,
      harness: null,
      model: null,
    });
  }

  for (const t of Object.values(board.tasks)) {
    const meta = taskMeta.get(t.task_id);
    tokens.push({
      task_id: t.task_id,
      plan_id: t.plan_id,
      status: t.status,
      pos: posFromStatus(t.status, meta?.role ?? t.role ?? null, verifyRole),
      attempt: meta?.attempt ?? t.attempt,
      tier: meta?.tier ?? t.tier,
      since: meta?.since ?? t.claimed_at ?? picked[picked.length - 1]?.ts ?? now.toISOString(),
      error_code: meta?.error_code ?? t.last_error,
      harness: meta?.harness ?? null,
      model: meta?.model ?? null,
    });
  }

  tokens.sort((a, b) => a.task_id.localeCompare(b.task_id));

  const approveWaiting = [...planAdded.keys()].filter((id) => !planApproved.has(id));
  const founderWaiting = tokens.filter((t) => t.status === "blocked_founder").map((t) => t.task_id);

  const needsYou = [
    ...approveWaiting.map((plan_id) => ({
      kind: "approve_plan" as const,
      id: plan_id,
      command: `efk approve ${plan_id}`,
      since: planAdded.get(plan_id)?.ts ?? now.toISOString(),
    })),
    ...tokens
      .filter((t) => t.status === "verified_pass" && releaseTier.has(t.tier))
      .map((t) => ({
        kind: "founder_release" as const,
        id: t.task_id,
        command: `efk release ${(taskMeta.get(t.task_id)?.run_id ?? t.task_id)}`,
        since: t.since,
      })),
    ...tokens
      .filter((t) => t.status === "blocked_founder" || t.status === "blocked")
      .map((t) => {
        const runId = taskMeta.get(t.task_id)?.run_id ?? t.task_id;
        return {
          kind: "attention" as const,
          id: t.task_id,
          command: runPathHelp(runId, t.error_code),
          since: t.since,
        };
      }),
  ];

  const activeStatuses = new Set<TaskStatus>(["claimed", "submitted"]);
  const nowMs = now.getTime();
  const nowItems = tokens
    .filter((t): t is Token & { status: TaskStatus } => t.status !== "awaiting_approval" && activeStatuses.has(t.status))
    .map((t) => {
      const claimedTs = claimedAtByTask.get(t.task_id);
      return {
        task_id: t.task_id,
        run_id: taskMeta.get(t.task_id)?.run_id ?? null,
        role: t.pos.at === "role" ? t.pos.role : "unknown",
        since: t.since,
        stuck: t.status === "claimed" && claimedTs !== undefined && nowMs - claimedTs > 30 * 60 * 1000,
      };
    })
    .sort((a, b) => a.task_id.localeCompare(b.task_id));

  const timeline = [...picked]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, 50)
    .map((e) => ({ seq: e.seq, ts: e.ts, label: LABELS[e.event](e), event: e.event, task_id: e.task_id }));

  const shipped = releasedTasks.size;
  const verifiedCount = verifiedSeen.size;

  return {
    factory: cfg.name,
    seq: picked[picked.length - 1]?.seq ?? 0,
    state_version: picked[picked.length - 1]?.state_version ?? 0,
    last_event_ts: picked[picked.length - 1]?.ts ?? null,
    reset: false,
    stages,
    gates: [
      { id: "approve_plan", waiting: approveWaiting },
      { id: "founder_release", waiting: founderWaiting },
    ],
    tokens,
    now: nowItems,
    needs_you: needsYou,
    timeline,
    stats: {
      shipped,
      median_build_ms: median(buildDurations),
      median_verify_ms: median(verifyDurations),
      first_pass_rate: verifiedCount === 0 ? null : firstPass.size / verifiedCount,
    },
  };
}
