import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config";
import type { Ctx } from "../ctx";
import type { Envelope, EventName, Stage } from "../events";
import { STAGES } from "../events";
import { pidAlive } from "../lock";
import { replay, type TaskStatus } from "../replay";
import { readDaemonHeartbeat } from "../commands/daemon";
import { parseActivityLine, readLastBytes, tailLines } from "./tail";

export type GateId = "approve_plan" | "human_release" | "founder_release";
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

export type RowLook = null | "quiet" | "slow" | "blocked";

export type PipelineRow = {
  task_id: string;
  plan_id: string;
  tier: string;
  state_label: string;
  role: string;
  model: string | null;
  attempt: number;
  max_attempts: number;
  since: string;
  elapsed_ms: number;
  usual_ms: number | null;
  heartbeat_ms: number | null;
  look: RowLook;
  latest: string;
  pr: number | null;
  attempts: ("pass" | "fail" | "running")[];
  build_ms?: number | null;
  verify_ms?: number | null;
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
  needs_you: {
    kind: "approve_plan" | "human_release" | "attention";
    id: string;
    command: string;
    since: string;
    title: string;
    reason: string;
    waited_ms: number;
  }[];
  timeline: { seq: number; ts: string; label: string; event: EventName; task_id: string | null; approved_via: "chat" | "tty" | null }[];
  stats: { shipped: number; median_build_ms: number | null; median_verify_ms: number | null; first_pass_rate: number | null };
  health: "needs_you" | "running" | "idle";
  counts: { planning: number; producing: number; verifying: number; releasing: number; released: number; blocked: number };
  pipeline: {
    planning: PipelineRow[];
    producing: PipelineRow[];
    verifying: PipelineRow[];
    releasing: PipelineRow[];
    released: PipelineRow[];
  };
  metrics: {
    shipped_total: number;
    shipped_7d: number;
    shipped_per_day: number[];
    first_pass_rate: number | null;
    median_build_ms: number | null;
    median_verify_ms: number | null;
    top_failing_checks: { id: string; count: number }[];
  };
  models: {
    role: string;
    adapter: string | null;
    model: string | null;
    attempts: number;
    pass: number;
    fail: number;
    first_pass_rate: number | null;
    median_ms: number | null;
  }[];
  daemon?: {
    running: boolean;
    last_tick_at: string | null;
    paused: null | { reason: string; roles: { id: string; failures: number }[] };
  };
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

type BuildViewOptions = { root?: string };

const MAX_ATTEMPTS = 2;
const QUIET_MS = 180_000;
const TAIL_BYTES = 64 * 1024;

const approvalLabel = (e: Envelope): string => {
  if (e.approved_via === "chat") return "in chat";
  return "at terminal";
};

const LABELS: Record<EventName, (e: Envelope) => string> = {
  plan_added: (e) => `Plan ${e.plan_id ?? "(unknown)"} added`,
  plan_approved: (e) => `Plan ${e.plan_id ?? "(unknown)"} approved ${approvalLabel(e)}`,
  plan_autonomy_revoked: (e) => `Plan ${e.plan_id ?? "(unknown)"} autonomy revoked`,
  plan_rejected: (e) => `Plan ${e.plan_id ?? "(unknown)"} rejected ${approvalLabel(e)}`,
  plan_reviewed: (e) => `Plan ${e.plan_id ?? "(unknown)"} review ${e.review_verdict ?? "(unknown)"}`,
  task_queued: (e) => `${e.task_id ?? "(task)"} queued for ${e.role ?? "worker"}`,
  claimed: (e) => `${e.role ?? "worker"} picked up ${e.task_id ?? "(task)"} (attempt ${e.attempt ?? 0})`,
  submitted: (e) => `${e.task_id ?? "(task)"} submitted`,
  checkpoint_passed: (e) => `${e.task_id ?? "(task)"} checkpoint passed`,
  verified_pass: (e) => `${e.task_id ?? "(task)"} verified pass`,
  verified_fail: (e) => `${e.task_id ?? "(task)"} verified fail`,
  requeued: (e) => `${e.task_id ?? "(task)"} requeued as ${e.status ?? "queued"}`,
  reverify: (e) => `${e.task_id ?? "(task)"} queued for reverify`,
  blocked_human: (e) => `${e.task_id ?? "(task)"} waiting on human`,
  blocked_founder: (e) => `${e.task_id ?? "(task)"} waiting on you`,
  blocked: (e) => `${e.task_id ?? "(task)"} blocked${e.error_code ? ` (${e.error_code})` : ""}`,
  unblocked: (e) => `${e.task_id ?? "(task)"} unblocked -> ${e.status ?? "queued"}${e.approved_via ? ` ${approvalLabel(e)}` : ""}`,
  released: (e) => `${e.task_id ?? "(task)"} released${e.approved_via ? ` ${approvalLabel(e)}` : ""}`,
  release_rejected: (e) => `${e.task_id ?? "(task)"} release rejected ${approvalLabel(e)}`,
  scored: (e) => `Scored ${e.run_id ?? "(run)"} with ${e.scorer_id ?? "(scorer)"}${e.flagged === true ? " (flagged)" : ""}`,
  review_failed: (e) => `Review failed for ${e.task_id ?? "(task)"}${e.error_code ? ` (${e.error_code})` : ""}`,
  review_claimed: (e) => `${e.task_id ?? "(task)"} reviewer lease claimed${e.lease_expires_at ? ` until ${e.lease_expires_at}` : ""}`,
  TAMPER_DETECTED: (e) => `${e.task_id ?? "(task)"} tamper detected`,
  RESULT_INVALID: (e) => `${e.task_id ?? "(task)"} invalid result`,
  CLAIM_EXPIRED: (e) => `${e.task_id ?? "(task)"} claim expired`,
  LOCK_RECOVERED: () => "Lock recovered",
  LOCK_FORCED: () => "Lock force-unlocked",
  conflict_rejected: () => "State-version conflict rejected",
  plan_revised: (e) => `Plan ${e.plan_id ?? "(unknown)"} revised`,
  task_cancelled: (e) => `${e.task_id ?? "(task)"} cancelled`,
  cancel_cleanup: (e) => `${e.task_id ?? "(task)"} cancel cleanup ${e.cleanup ?? "none"}`,
  workflow_imported: (e) => `Workflow imported: ${e.workflow_title ?? "(workflow)"}`,
  skill_proposed: (e) => `Skill proposed: ${e.skill_name ?? "(skill)"} for ${e.role ?? "(role)"}`,
  skill_approved: (e) => `Skill approved: ${e.skill_name ?? "(skill)"} for ${e.role ?? "(role)"}`,
  skill_removed: (e) => `Skill removed: ${e.skill_name ?? "(skill)"} from ${e.role ?? "(role)"}`,
  skill_referenced: (e) => `Skill referenced: ${e.skill_source ?? "(source)"} [${e.skill_tier ?? "community"}] for ${e.role ?? "(role)"}`,
  skill_unreferenced: (e) => `Skill unreferenced: ${e.skill_source ?? "(source)"} for ${e.role ?? "(role)"}`,
  skill_audited: (e) => `Skill audited: ${e.skill_source ?? "(source)"} ${e.skill_audit_verdict ?? "fail"}`,
  role_prompt_approved: (e) => `Role prompt approved: ${e.role ?? "(role)"}`,
  lesson_approved: (e) => `Lesson approved: ${e.role ?? "(role)"}/${e.lesson_id ?? "(lesson)"}`,
  lesson_reverted: (e) => `Lesson reverted: ${e.role ?? "(role)"}/${e.lesson_id ?? "(lesson)"}`,
  workflow_approved: (e) => `Workflow approved: ${e.workflow_id ?? "(workflow)"}`,
  config_applied: (e) => `Config applied${e.approved_via ? ` ${approvalLabel(e)}` : ""}`,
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

const planPrefix = (planId: string): string => {
  const idx = planId.indexOf("-");
  return idx === -1 ? planId : planId.slice(0, idx);
};

const supersedingPlanPattern = (planId: string): RegExp => {
  const prefix = planPrefix(planId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${prefix}(?:r?\\d+)-`);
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
    case "blocked_human":
    case "blocked_founder":
      return { at: "gate", gate: "human_release" };
    case "blocked":
      return { at: "role", role: role ?? "unknown" };
    case "released":
      return { at: "shipped" };
    case "cancelled":
      return { at: "stage_inbox", stage: "PLAN" };
  }
};

function dayKeyLocal(ts: string): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function runPath(root: string | undefined, runId: string, file: string): string | null {
  if (!root) return null;
  return join(root, ".factory", "runs", runId, file);
}

function artifactsPath(root: string | undefined, runId: string, file: string): string | null {
  if (!root) return null;
  return join(root, ".factory", "artifacts", runId, file);
}

export function failReason(root: string | null, runId: string | null, fallback: string | null): string {
  if (!runId || !root) return fallback ?? "unknown";
  const verdictFile = join(root, ".factory", "runs", runId, "verdict.json");
  if (!existsSync(verdictFile)) return fallback ?? "unknown";
  try {
    const v = JSON.parse(readFileSync(verdictFile, "utf8")) as {
      l1?: Array<{ id?: string; code?: number }>;
      l2?: Array<{ id?: string; score?: number }>;
    };
    const badL1 = (v.l1 ?? []).find((x) => typeof x?.id === "string" && typeof x?.code === "number" && x.code !== 0);
    if (badL1?.id) return badL1.id;
    const badL2 = (v.l2 ?? []).find((x) => typeof x?.id === "string" && typeof x?.score === "number" && x.score !== 1);
    if (badL2?.id) return badL2.id;
    return fallback ?? "unknown";
  } catch {
    return fallback ?? "unknown";
  }
}

function readPrNumber(root: string | undefined, runId: string | null): number | null {
  if (!runId) return null;
  const p = artifactsPath(root, runId, "pr.json");
  if (!p || !existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as { number?: unknown };
    return typeof parsed.number === "number" ? parsed.number : null;
  } catch {
    return null;
  }
}

function lastWorkerLine(root: string | undefined, runId: string | null): string | null {
  if (!runId) return null;
  const p = runPath(root, runId, "worker.log");
  if (!p || !existsSync(p)) return null;
  const lines = tailLines(readLastBytes(p, TAIL_BYTES), 20);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line) continue;
    const parsed = parseActivityLine(line);
    const trimmed = parsed.line.trim();
    if (trimmed === "") continue;
    if (/^[a-z_]+$/.test(trimmed)) continue;
    return parsed.line;
  }
  return null;
}

function heartbeatMs(root: string | undefined, runId: string | null, nowMs: number): number | null {
  if (!runId) return null;
  const p = runPath(root, runId, "worker.log");
  if (!p || !existsSync(p)) return null;
  try {
    return Math.max(0, nowMs - statSync(p).mtimeMs);
  } catch {
    return null;
  }
}

export function buildView(cfg: Config, events: readonly Envelope[], uptoSeq?: number, now = new Date(), options: BuildViewOptions = {}): View {
  const upto = uptoSeq ?? Number.POSITIVE_INFINITY;
  const picked = events.filter((e) => e.seq <= upto);
  const board = replay(picked);

  const roleToAdapter = new Map(cfg.roles.map((r) => [r.id, r.adapter ?? null]));
  const adapterToRole = new Map<string, string>();
  for (const role of cfg.roles) {
    if (!role.adapter) continue;
    if (!adapterToRole.has(role.adapter)) adapterToRole.set(role.adapter, role.id);
  }

  const stages = STAGES.map((stage) => ({
    id: stage,
    roles: cfg.roles
      .filter((r) => r.stage === stage)
      .map((r) => ({ id: r.id, adapter: r.adapter ?? null, model: (r.adapter ? cfg.adapters[r.adapter]?.model : null) ?? null })),
  }));

  const verifyRole = cfg.roles.find((r) => r.stage === "VERIFY")?.id ?? null;

  const planAdded = new Map<string, Envelope>();
  const taskMeta = new Map<string, TaskMeta>();
  const claimedAt = new Map<string, number>();
  const claimedAtByTask = new Map<string, number>();
  const submittedAt = new Map<string, number>();
  const verifiedAt = new Map<string, number>();
  const claimedAttemptMeta = new Map<string, { role: string; model: string | null }>();
  const buildDurations: number[] = [];
  const verifyDurations: number[] = [];
  const verifiedSeen = new Set<string>();
  const firstPass = new Set<string>();
  const releasedTasks = new Set<string>();
  const taskEvents = new Map<string, Envelope[]>();
  const taskLastStage = new Map<string, Stage | null>();
  const taskFailCount = new Map<string, number>();

  type AttemptState = "pass" | "fail" | "running";
  const attemptsByTask = new Map<string, Map<number, AttemptState>>();

  for (const e of picked) {
    if ((e.event === "plan_added" || e.event === "plan_revised") && e.plan_id) planAdded.set(e.plan_id, e);

    if (e.task_id) {
      const list = taskEvents.get(e.task_id) ?? [];
      list.push(e);
      taskEvents.set(e.task_id, list);
      taskLastStage.set(e.task_id, (e.stage as Stage | null) ?? taskLastStage.get(e.task_id) ?? null);
    }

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
      const role = (e.harness ? adapterToRole.get(e.harness) : null) ?? e.role ?? "unknown";
      const model = e.model ?? (e.harness ? cfg.adapters[e.harness]?.model ?? null : null);
      claimedAttemptMeta.set(`${e.task_id}\u0000${attempt}`, { role, model });
      const states = attemptsByTask.get(e.task_id) ?? new Map<number, AttemptState>();
      states.set(attempt, "running");
      attemptsByTask.set(e.task_id, states);
    }
    if (e.event === "submitted" && e.run_id) {
      submittedAt.set(e.run_id, Date.parse(e.ts));
      const c = claimedAt.get(e.run_id);
      if (c !== undefined) buildDurations.push(Date.parse(e.ts) - c);
      const states = attemptsByTask.get(e.task_id) ?? new Map<number, AttemptState>();
      states.set(attempt, "running");
      attemptsByTask.set(e.task_id, states);
    }
    if ((e.event === "checkpoint_passed" || e.event === "verified_pass" || e.event === "verified_fail") && e.run_id) {
      const verifiedTs = Date.parse(e.ts);
      verifiedAt.set(e.run_id, verifiedTs);
      const s = submittedAt.get(e.run_id);
      if (s !== undefined) verifyDurations.push(verifiedTs - s);
      verifiedSeen.add(e.task_id);
      if (e.event === "verified_pass" && (e.attempt ?? 0) === 1) firstPass.add(e.task_id);
      if (e.event === "verified_fail") taskFailCount.set(e.task_id, (taskFailCount.get(e.task_id) ?? 0) + 1);
      const states = attemptsByTask.get(e.task_id) ?? new Map<number, AttemptState>();
      states.set(attempt, e.event === "verified_fail" ? "fail" : "pass");
      attemptsByTask.set(e.task_id, states);
    }
    if (e.event === "released") releasedTasks.add(e.task_id);
  }

  const releaseTier = new Set(["HUMAN", "FOUNDER", "REVIEWED"]);
  const planAwaitsApproval = (planId: string): boolean => {
    const p = board.plans[planId];
    if (!p) return false;
    if (p.approved_at === null) return true;
    return p.latest_sha256 !== p.approved_sha256;
  };
  const planReviewState = (planId: string): "in review" | "review failed" | "reviewed" => {
    const p = board.plans[planId];
    if (!cfg.plan_review?.required) return "reviewed";
    if (!p || !p.latest_sha256) return "in review";
    if (p.review_verdict === "pass" && p.reviewed_sha256 === p.latest_sha256) return "reviewed";
    if (p.review_verdict === "fail" && p.reviewed_sha256 === p.latest_sha256) return "review failed";
    return "in review";
  };
  const runPathHelp = (runId: string, errorCode: string | null) =>
    `See .factory/runs/${runId}/ — re-plan or resume${errorCode ? ` (${errorCode})` : ""}`;

  const tokens: Token[] = [];

  for (const [planId, e] of planAdded.entries()) {
    if (!planAwaitsApproval(planId)) continue;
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

  const approveWaiting = [...planAdded.keys()].filter((id) => {
    if (!planAwaitsApproval(id)) return false;
    if (!cfg.plan_review?.required) return true;
    const p = board.plans[id];
    return Boolean(p && p.review_verdict === "pass" && p.reviewed_sha256 === p.latest_sha256);
  });

  const nowMs = now.getTime();

  const releasedPlans: Array<{ plan_id: string; task_id: string; released_at_ms: number }> = [];
  for (const e of picked) {
    if (e.event !== "released" || !e.plan_id || !e.task_id) continue;
    releasedPlans.push({ plan_id: e.plan_id, task_id: e.task_id, released_at_ms: Date.parse(e.ts) });
  }
  releasedPlans.sort((a, b) => a.released_at_ms - b.released_at_ms || a.task_id.localeCompare(b.task_id));

  const supersededByTask = new Map<string, string>();
  for (const t of tokens) {
    if (t.status !== "blocked" && t.status !== "blocked_founder" && t.status !== "blocked_human" && t.status !== "verified_pass") continue;
    const blockedAt = Date.parse(t.since);
    const planMatcher = supersedingPlanPattern(t.plan_id);
    const hit = releasedPlans.find((c) => c.released_at_ms > blockedAt && c.plan_id !== t.plan_id && planMatcher.test(c.plan_id));
    if (hit) supersededByTask.set(t.task_id, hit.task_id);
  }

  const humanWaiting = tokens
    .filter((t) => (t.status === "blocked_founder" || t.status === "blocked_human") && !supersededByTask.has(t.task_id))
    .map((t) => t.task_id);

  const failReasonMemo = new Map<string, string>();
  const readFailReason = (_taskId: string, runId: string | null, fallback: string | null): string => {
    const key = `${runId ?? ""}\u0000${fallback ?? ""}`;
    const hit = failReasonMemo.get(key);
    if (hit !== undefined) return hit;
    const next = failReason(options.root ?? null, runId, fallback);
    failReasonMemo.set(key, next);
    return next;
  };

  const needsYou = [
    ...approveWaiting.map((plan_id) => ({
      kind: "approve_plan" as const,
      id: plan_id,
      command: `efk approve ${plan_id}`,
      since: planAdded.get(plan_id)?.ts ?? now.toISOString(),
      title: "Plan approval needed",
      reason: `Plan ${plan_id} is waiting for your approval`,
      waited_ms: Math.max(0, nowMs - Date.parse(planAdded.get(plan_id)?.ts ?? now.toISOString())),
    })),
    ...tokens
      .filter((t) => t.status === "verified_pass" && releaseTier.has(t.tier) && !supersededByTask.has(t.task_id))
      .map((t) => ({
        kind: "human_release" as const,
        id: t.task_id,
        command: `efk release ${(taskMeta.get(t.task_id)?.run_id ?? t.task_id)}`,
        since: t.since,
        title: "Release needed",
        reason: `${t.task_id} passed checks and needs your release`,
        waited_ms: Math.max(0, nowMs - Date.parse(t.since)),
      })),
    ...tokens
      .filter((t) => (t.status === "blocked_founder" || t.status === "blocked_human" || t.status === "blocked") && !supersededByTask.has(t.task_id))
      .map((t) => {
        const runId = taskMeta.get(t.task_id)?.run_id ?? t.task_id;
        const failCount = taskFailCount.get(t.task_id) ?? 0;
        const reason =
          failCount > 0
            ? `${t.task_id} failed ${failCount} times — last failure: ${readFailReason(t.task_id, runId, t.error_code)}`
            : `${t.task_id} stopped: ${t.error_code ?? "unknown"}`;
        return {
          kind: "attention" as const,
          id: t.task_id,
          command: runPathHelp(runId, t.error_code),
          since: t.since,
          title: "Needs a look",
          reason,
          waited_ms: Math.max(0, nowMs - Date.parse(t.since)),
        };
      }),
  ];

  const activeStatuses = new Set<TaskStatus>(["claimed", "submitted"]);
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
    .map((e) => {
      const approvedVia: "chat" | "tty" | null = e.approved_via === "chat" || e.approved_via === "tty" ? e.approved_via : null;
      return {
        seq: e.seq,
        ts: e.ts,
        label: LABELS[e.event](e),
        event: e.event,
        task_id: e.task_id,
        approved_via: approvedVia,
      };
    });

  const shipped = releasedTasks.size;
  const verifiedCount = verifiedSeen.size;

  const buildMedian = median(buildDurations);
  const verifyMedian = median(verifyDurations);
  const buildUsual = buildDurations.length >= 3 ? buildMedian : null;
  const verifyUsual = verifyDurations.length >= 3 ? verifyMedian : null;

  const pipeline: View["pipeline"] = { planning: [], producing: [], verifying: [], releasing: [], released: [] };

  for (const [planId, e] of planAdded.entries()) {
    if (!planAwaitsApproval(planId)) continue;
    const elapsed = Math.max(0, nowMs - Date.parse(e.ts));
    const reviewState = planReviewState(planId);
    pipeline.planning.push({
      task_id: `plan:${planId}`,
      plan_id: planId,
      tier: e.tier ?? "AUTO",
      state_label: reviewState === "reviewed" ? "Waiting for you" : reviewState === "review failed" ? "Review failed" : "In review",
      role: "planner",
      model: null,
      attempt: 0,
      max_attempts: MAX_ATTEMPTS,
      since: e.ts,
      elapsed_ms: elapsed,
      usual_ms: null,
      heartbeat_ms: null,
      look: null,
      latest: "Waiting for you",
      pr: null,
      attempts: [],
    });
  }

  const lookPriority = (look: RowLook): number => {
    if (look === "blocked") return 0;
    if (look === "quiet") return 1;
    if (look === "slow") return 2;
    return 3;
  };

  for (const t of Object.values(board.tasks)) {
    const meta = taskMeta.get(t.task_id);
    const status = t.status;
    const since = meta?.since ?? t.claimed_at ?? picked[picked.length - 1]?.ts ?? now.toISOString();
    const elapsed = Math.max(0, nowMs - Date.parse(since));
    const attempt = meta?.attempt ?? t.attempt;
    const claimMeta = claimedAttemptMeta.get(`${t.task_id}\u0000${attempt}`);
    const role = claimMeta?.role ?? meta?.role ?? t.role ?? "unknown";
    const model = claimMeta?.model ?? meta?.model ?? null;
    const runId = meta?.run_id ?? t.run_id;
    const hbMs = heartbeatMs(options.root, runId, nowMs);
    const stateAttempts = attemptsByTask.get(t.task_id);
    const attempts = stateAttempts ? [...stateAttempts.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]) : [];

    let bucket: keyof View["pipeline"] = "planning";
    let stateLabel = "";
    let usualMs: number | null = null;

    const claimedEver = (taskEvents.get(t.task_id) ?? []).some((e) => e.event === "claimed");

    if (status === "queued" && !claimedEver) {
      bucket = "planning";
      stateLabel = "Approved, not started";
    } else if (status === "claimed") {
      bucket = "producing";
      stateLabel = "Building";
      usualMs = buildUsual;
    } else if (status === "submitted") {
      bucket = "verifying";
      stateLabel = "Checking";
      usualMs = verifyUsual;
    } else if (status === "verified_pass") {
      const supersededBy = supersededByTask.get(t.task_id);
      if (supersededBy) {
        bucket = "released";
        stateLabel = `Superseded by ${supersededBy}`;
      } else {
        bucket = "releasing";
        stateLabel = releaseTier.has(meta?.tier ?? t.tier) ? "Waiting for you" : "Releasing";
      }
    } else if (status === "released") {
      bucket = "released";
      stateLabel = "Released";
    } else if (status === "verified_fail") {
      bucket = "producing";
      stateLabel = "Failed checks";
    } else if (status === "blocked" || status === "blocked_founder" || status === "blocked_human") {
      const supersededBy = supersededByTask.get(t.task_id);
      if (supersededBy) {
        bucket = "released";
        stateLabel = `Superseded by ${supersededBy}`;
      } else {
        const stage = taskLastStage.get(t.task_id);
        if (stage === "PLAN") bucket = "planning";
        else if (stage === "PRODUCE") bucket = "producing";
        else if (stage === "VERIFY") bucket = "verifying";
        else if (stage === "RELEASE") bucket = "releasing";
        else bucket = "producing";
        stateLabel = "Blocked";
      }
    }

    let look: RowLook = null;
    if ((status === "blocked" || status === "blocked_founder" || status === "blocked_human") && !supersededByTask.has(t.task_id)) look = "blocked";
    else if (status === "claimed" && hbMs !== null && hbMs > QUIET_MS) look = "quiet";
    else if (usualMs !== null && elapsed > usualMs * 2) look = "slow";

    const latest = status === "claimed" || status === "submitted" ? (lastWorkerLine(options.root, runId) ?? stateLabel) : stateLabel;

    pipeline[bucket].push({
      task_id: t.task_id,
      plan_id: t.plan_id,
      tier: meta?.tier ?? t.tier,
      state_label: stateLabel,
      role,
      model,
      attempt,
      max_attempts: MAX_ATTEMPTS,
      since,
      elapsed_ms: elapsed,
      usual_ms: usualMs,
      heartbeat_ms: hbMs,
      look,
      latest,
      pr: readPrNumber(options.root, runId),
      attempts,
      build_ms: runId ? (() => {
        const c = claimedAt.get(runId);
        const s = submittedAt.get(runId);
        if (c === undefined || s === undefined) return null;
        return Math.max(0, s - c);
      })() : null,
      verify_ms: runId ? (() => {
        const s = submittedAt.get(runId);
        const v = verifiedAt.get(runId);
        if (s === undefined || v === undefined) return null;
        return Math.max(0, v - s);
      })() : null,
    });
  }

  for (const key of ["planning", "producing", "verifying", "releasing"] as const) {
    pipeline[key].sort((a, b) => {
      const lp = lookPriority(a.look) - lookPriority(b.look);
      if (lp !== 0) return lp;
      if (b.elapsed_ms !== a.elapsed_ms) return b.elapsed_ms - a.elapsed_ms;
      return a.task_id.localeCompare(b.task_id);
    });
  }
  pipeline.released.sort((a, b) => Date.parse(b.since) - Date.parse(a.since));

  const releaseEvents = picked.filter((e) => e.event === "released");
  const today = new Date(now);
  const days: string[] = [];
  for (let i = 13; i >= 0; i -= 1) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    days.push(dayKeyLocal(d.toISOString()));
  }
  const countsByDay = new Map(days.map((k) => [k, 0]));
  for (const e of releaseEvents) {
    const key = dayKeyLocal(e.ts);
    if (countsByDay.has(key)) countsByDay.set(key, (countsByDay.get(key) ?? 0) + 1);
  }
  const shippedPerDay = days.map((k) => countsByDay.get(k) ?? 0);
  const shipped7d = shippedPerDay.slice(-7).reduce((sum, n) => sum + n, 0);

  const failingChecks = new Map<string, number>();
  if (options.root) {
    const runIds = new Set(
      picked
        .map((e) => e.run_id)
        .filter((runId): runId is string => typeof runId === "string" && runId.trim() !== ""),
    );
    for (const runId of runIds) {
      const verdictFile = runPath(options.root, runId, "verdict.json");
      if (!verdictFile || !existsSync(verdictFile)) continue;
      try {
        const verdict = JSON.parse(readFileSync(verdictFile, "utf8")) as {
          l1?: Array<{ id?: unknown; code?: unknown }>;
          l2?: Array<{ id?: unknown; score?: unknown }>;
        };
        for (const row of verdict.l1 ?? []) {
          if (typeof row.id === "string" && typeof row.code === "number" && row.code !== 0) {
            failingChecks.set(row.id, (failingChecks.get(row.id) ?? 0) + 1);
          }
        }
        for (const row of verdict.l2 ?? []) {
          if (typeof row.id === "string" && typeof row.score === "number" && row.score !== 1) {
            failingChecks.set(row.id, (failingChecks.get(row.id) ?? 0) + 1);
          }
        }
      } catch {
        // ignore unreadable verdict files in summary metrics
      }
    }
  }

  type ModelRollup = {
    role: string;
    adapter: string | null;
    model: string | null;
    attempts: number;
    pass: number;
    fail: number;
    firstPassNum: number;
    firstPassDen: number;
    durations: number[];
    attemptKeys: Set<string>;
    builderVerdicts: Map<string, "pass" | "fail">;
  };
  const byModel = new Map<string, ModelRollup>();
  const attemptToBuilder = new Map<string, string>();
  const firstVerdictByTask = new Set<string>();

  const modelKey = (role: string, adapter: string | null, modelName: string | null) => `${role}\u0000${adapter ?? ""}\u0000${modelName ?? ""}`;
  const ensureModel = (role: string, adapter: string | null, modelName: string | null): ModelRollup => {
    const key = modelKey(role, adapter, modelName);
    const existing = byModel.get(key);
    if (existing) return existing;
    const created: ModelRollup = {
      role,
      adapter,
      model: modelName,
      attempts: 0,
      pass: 0,
      fail: 0,
      firstPassNum: 0,
      firstPassDen: 0,
      durations: [],
      attemptKeys: new Set(),
      builderVerdicts: new Map(),
    };
    byModel.set(key, created);
    return created;
  };

  const runClaimedAt = new Map<string, number>();
  const runSubmittedAt = new Map<string, number>();

  for (const e of picked) {
    if (e.event === "claimed" && e.task_id && e.run_id) {
      const builderAdapter = e.harness ?? ((e.role ? roleToAdapter.get(e.role) : null) ?? null);
      const builderRole = (builderAdapter ? adapterToRole.get(builderAdapter) : null) ?? e.role ?? "unknown";
      const builderModel = e.model ?? (builderAdapter ? cfg.adapters[builderAdapter]?.model ?? null : null);
      const bucket = ensureModel(builderRole, builderAdapter, builderModel ?? null);
      const attemptKey = `${e.task_id}\u0000${e.attempt ?? 0}`;
      bucket.attemptKeys.add(attemptKey);
      bucket.attempts = bucket.attemptKeys.size;
      attemptToBuilder.set(attemptKey, modelKey(bucket.role, bucket.adapter, bucket.model));
      runClaimedAt.set(e.run_id, Date.parse(e.ts));
    }
    if (e.event === "submitted" && e.run_id) runSubmittedAt.set(e.run_id, Date.parse(e.ts));
    if ((e.event === "verified_pass" || e.event === "verified_fail") && e.task_id) {
      const attemptKey = `${e.task_id}\u0000${e.attempt ?? 0}`;
      const verdict: "pass" | "fail" = e.event === "verified_pass" ? "pass" : "fail";

      const key = attemptToBuilder.get(attemptKey);
      if (key) {
        const buildBucket = byModel.get(key);
        if (buildBucket) {
          buildBucket.builderVerdicts.set(attemptKey, verdict);
          const taskKey = e.task_id;
          if (!firstVerdictByTask.has(taskKey) && (e.attempt ?? 0) === 1) {
            firstVerdictByTask.add(taskKey);
            buildBucket.firstPassDen += 1;
            if (verdict === "pass") buildBucket.firstPassNum += 1;
          }

          if (e.run_id) {
            const started = runClaimedAt.get(e.run_id);
            const submitted = runSubmittedAt.get(e.run_id);
            if (started !== undefined && submitted !== undefined) {
              buildBucket.durations.push(Date.parse(e.ts) - started);
            }
          }
        }
      }

      const verifyAdapter = e.harness ?? (verifyRole ? roleToAdapter.get(verifyRole) ?? null : null);
      const verifyRoleId = (verifyAdapter ? adapterToRole.get(verifyAdapter) : null) ?? e.role ?? verifyRole ?? "unknown";
      const verifyModel = e.model ?? (verifyAdapter ? cfg.adapters[verifyAdapter]?.model ?? null : null);
      const verifyBucket = ensureModel(verifyRoleId, verifyAdapter, verifyModel ?? null);
      verifyBucket.attempts += 1;
      if (verdict === "pass") verifyBucket.pass += 1;
      else verifyBucket.fail += 1;
      if ((e.attempt ?? 0) === 1) {
        verifyBucket.firstPassDen += 1;
        if (verdict === "pass") verifyBucket.firstPassNum += 1;
      }
      if (e.run_id) {
        const submitted = runSubmittedAt.get(e.run_id);
        if (submitted !== undefined) verifyBucket.durations.push(Date.parse(e.ts) - submitted);
      }
    }
  }

  for (const bucket of byModel.values()) {
    if (bucket.builderVerdicts.size === 0) continue;
    let pass = 0;
    let fail = 0;
    for (const verdict of bucket.builderVerdicts.values()) {
      if (verdict === "pass") pass += 1;
      else fail += 1;
    }
    bucket.pass = pass;
    bucket.fail = fail;
    bucket.attempts = Math.max(bucket.attempts, bucket.attemptKeys.size);
  }

  const models = [...byModel.values()]
    .map((m) => ({
      role: m.role,
      adapter: m.adapter,
      model: m.model,
      attempts: m.attempts,
      pass: m.pass,
      fail: m.fail,
      first_pass_rate: m.firstPassDen === 0 ? null : m.firstPassNum / m.firstPassDen,
      median_ms: median(m.durations),
    }))
    .sort((a, b) => a.role.localeCompare(b.role) || (a.adapter ?? "").localeCompare(b.adapter ?? "") || (a.model ?? "").localeCompare(b.model ?? ""));

  let daemonRunning = false;
  let daemonLastTickAt: string | null = null;
  let daemonPaused: null | { reason: string; roles: { id: string; failures: number }[] } = null;
  const daemonPidPath = options.root ? join(options.root, ".factory", "daemon.pid") : join(".factory", "daemon.pid");
  if (existsSync(daemonPidPath)) {
    try {
      const p = Number.parseInt(readFileSync(daemonPidPath, "utf8").trim(), 10);
      daemonRunning = Number.isInteger(p) && p > 0 && pidAlive(p);
    } catch {
      daemonRunning = false;
    }
  }
  if (options.root) {
    const hb = readDaemonHeartbeat({ root: options.root } as Ctx);
    if (hb) {
      daemonLastTickAt = hb.last_tick_at || null;
      const rolePauses = Object.entries(hb.roles ?? {})
        .filter(([, row]) => row.paused === "REPEATED_FAILURES")
        .map(([id, row]) => ({ id, failures: row.failures }))
        .sort((a, b) => a.id.localeCompare(b.id));
      if (hb.paused === "BUDGET_EXCEEDED") daemonPaused = { reason: "BUDGET_EXCEEDED", roles: [] };
      else if (rolePauses.length > 0) daemonPaused = { reason: "REPEATED_FAILURES", roles: rolePauses };
    }
  }

  return {
    factory: cfg.name,
    seq: picked[picked.length - 1]?.seq ?? 0,
    state_version: picked[picked.length - 1]?.state_version ?? 0,
    last_event_ts: picked[picked.length - 1]?.ts ?? null,
    reset: false,
    stages,
    gates: [
      { id: "approve_plan", waiting: approveWaiting },
      { id: "human_release", waiting: humanWaiting },
    ],
    tokens,
    now: nowItems,
    needs_you: needsYou,
    timeline,
    stats: {
      shipped,
      median_build_ms: buildMedian,
      median_verify_ms: verifyMedian,
      first_pass_rate: verifiedCount === 0 ? null : firstPass.size / verifiedCount,
    },
    health: needsYou.length > 0 ? "needs_you" : nowItems.length > 0 ? "running" : "idle",
    counts: {
      planning: pipeline.planning.length,
      producing: pipeline.producing.length,
      verifying: pipeline.verifying.length,
      releasing: pipeline.releasing.length,
      released: pipeline.released.length,
      blocked: tokens.filter((t) => (t.status === "blocked" || t.status === "blocked_founder" || t.status === "blocked_human") && !supersededByTask.has(t.task_id)).length,
    },
    pipeline,
    metrics: {
      shipped_total: shipped,
      shipped_7d: shipped7d,
      shipped_per_day: shippedPerDay,
      first_pass_rate: verifiedCount === 0 ? null : firstPass.size / verifiedCount,
      median_build_ms: buildMedian,
      median_verify_ms: verifyMedian,
      top_failing_checks: [...failingChecks.entries()]
        .map(([id, count]) => ({ id, count }))
        .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
        .slice(0, 3),
    },
    models,
    daemon: {
      running: daemonRunning,
      last_tick_at: daemonLastTickAt,
      paused: daemonPaused,
    },
  };
}
