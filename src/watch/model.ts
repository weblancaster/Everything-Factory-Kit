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
  needs_you: { kind: "approve_plan" | "founder_release"; id: string; command: string; since: string }[];
  timeline: { seq: number; ts: string; label: string; event: EventName; task_id: string | null }[];
  stats: { shipped: number; median_build_ms: number | null; median_verify_ms: number | null; first_pass_rate: number | null };
};

type TaskMeta = {
  role: string | null;
  since: string | null;
  attempt: number;
  harness: string | null;
  model: string | null;
  error_code: string | null;
  run_id: string | null;
};

const timelineLabel = (e: Envelope): string => {
  const task = e.task_id ?? "task";
  const role = e.role ?? "role";
  const attempt = e.attempt ?? 0;
  const labels: Record<EventName, string> = {
    plan_added: `Plan ${e.plan_id ?? "plan"} added`,
    plan_approved: `Plan ${e.plan_id ?? "plan"} approved`,
    task_queued: `${task} queued for ${role}`,
    claimed: `${role} picked up ${task} (attempt ${attempt})`,
    submitted: `${role} submitted ${task}`,
    verified_pass: `${task} passed verify`,
    verified_fail: `${task} failed verify`,
    requeued: `${task} moved to ${e.status ?? "queued"}`,
    blocked_founder: `${task} needs founder`,
    blocked: `${task} blocked${e.error_code ? ` (${e.error_code})` : ""}`,
    released: `${task} released`,
    review_failed: `Review failed for ${task}${e.error_code ? ` (${e.error_code})` : ""}`,
    TAMPER_DETECTED: `${task} tamper detected`,
    RESULT_INVALID: `${task} result invalid`,
    CLAIM_EXPIRED: `${task} claim expired`,
    LOCK_RECOVERED: "Lock recovered",
  };
  return labels[e.event];
};

const median = (vals: number[]): number | null => {
  if (vals.length === 0) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
};

const posFromStatus = (status: TaskStatus, role: string | null): TokenPos => {
  switch (status) {
    case "queued":
      return { at: "stage_inbox", stage: "PRODUCE" };
    case "claimed":
      return { at: "role", role: role ?? "engineer" };
    case "submitted":
      return { at: "stage_inbox", stage: "VERIFY" };
    case "verified_pass":
      return { at: "stage_inbox", stage: "RELEASE" };
    case "verified_fail":
      return { at: "stage_inbox", stage: "PRODUCE" };
    case "blocked_founder":
      return { at: "gate", gate: "founder_release" };
    case "blocked":
      return { at: "role", role: role ?? "engineer" };
    case "released":
      return { at: "shipped" };
  }
};

export function buildView(cfg: Config, events: readonly Envelope[], uptoSeq?: number, now = new Date()): View {
  const effective = events.filter((e) => (uptoSeq === undefined ? true : e.seq <= uptoSeq));
  const board = replay(effective);

  const taskMeta = new Map<string, TaskMeta>();
  const planTaskCounts = new Map<string, number>();
  const claimByRun = new Map<string, string>();
  const submitByRun = new Map<string, string>();
  const buildDurations: number[] = [];
  const verifyDurations: number[] = [];
  const firstVerify = new Map<string, "pass" | "fail">();

  for (const e of effective) {
    if (e.task_id) {
      if (e.event === "task_queued") {
        planTaskCounts.set(e.plan_id ?? "", (planTaskCounts.get(e.plan_id ?? "") ?? 0) + 1);
      }
      const prev = taskMeta.get(e.task_id) ?? {
        role: null,
        since: null,
        attempt: 0,
        harness: null,
        model: null,
        error_code: null,
        run_id: null,
      };
      if (e.role) prev.role = e.role;
      if (e.attempt !== null) prev.attempt = e.attempt;
      if (e.harness !== null) prev.harness = e.harness;
      if (e.model !== null) prev.model = e.model;
      if (e.error_code !== null) prev.error_code = e.error_code;
      if (e.run_id !== null) prev.run_id = e.run_id;
      if (["task_queued", "claimed", "submitted", "verified_pass", "verified_fail", "requeued", "blocked", "blocked_founder", "released"].includes(e.event)) {
        prev.since = e.ts;
      }
      taskMeta.set(e.task_id, prev);
    }

    if (e.event === "claimed" && e.run_id) claimByRun.set(e.run_id, e.ts);
    if (e.event === "submitted" && e.run_id) {
      submitByRun.set(e.run_id, e.ts);
      const claimedTs = claimByRun.get(e.run_id);
      if (claimedTs) buildDurations.push(Date.parse(e.ts) - Date.parse(claimedTs));
    }
    if ((e.event === "verified_pass" || e.event === "verified_fail") && e.run_id) {
      const submittedTs = submitByRun.get(e.run_id);
      if (submittedTs) verifyDurations.push(Date.parse(e.ts) - Date.parse(submittedTs));
      if (e.task_id && !firstVerify.has(e.task_id)) firstVerify.set(e.task_id, e.event === "verified_pass" ? "pass" : "fail");
    }
  }

  const stages = STAGES.map((stage) => ({
    id: stage,
    roles: cfg.roles
      .filter((r) => r.stage === stage)
      .map((r) => ({ id: r.id, adapter: r.adapter ?? null, model: r.adapter ? cfg.adapters[r.adapter]?.model ?? null : null })),
  }));

  const tokens: Token[] = [];
  for (const task of Object.values(board.tasks)) {
    const meta = taskMeta.get(task.task_id);
    tokens.push({
      task_id: task.task_id,
      plan_id: task.plan_id,
      status: task.status,
      pos: posFromStatus(task.status, meta?.role ?? task.role),
      attempt: task.attempt,
      tier: task.tier,
      since: meta?.since ?? effective[effective.length - 1]?.ts ?? now.toISOString(),
      error_code: task.last_error,
      harness: meta?.harness ?? null,
      model: meta?.model ?? null,
    });
  }

  for (const [planId, plan] of Object.entries(board.plans)) {
    if ((planTaskCounts.get(planId) ?? 0) > 0) continue;
    tokens.push({
      task_id: `plan:${planId}`,
      plan_id: planId,
      status: plan.approved_at ? "queued" : "awaiting_approval",
      pos: plan.approved_at ? { at: "stage_inbox", stage: "PRODUCE" } : { at: "gate", gate: "approve_plan" },
      attempt: 0,
      tier: "FOUNDER",
      since: plan.approved_at ?? effective.find((e) => e.plan_id === planId)?.ts ?? now.toISOString(),
      error_code: null,
      harness: null,
      model: null,
    });
  }

  const approveWaiting = Object.entries(board.plans)
    .filter(([, p]) => p.approved_at === null)
    .map(([planId]) => planId);
  const founderWaiting = Object.values(board.tasks)
    .filter((t) => t.status === "blocked_founder")
    .map((t) => t.task_id);

  const needsYou = [
    ...approveWaiting.map((planId) => ({
      kind: "approve_plan" as const,
      id: planId,
      command: `efk approve ${planId}`,
      since: effective.find((e) => e.plan_id === planId)?.ts ?? now.toISOString(),
    })),
    ...Object.values(board.tasks)
      .filter((t) => t.status === "blocked_founder")
      .map((t) => ({
        kind: "founder_release" as const,
        id: t.task_id,
        command: `efk release ${t.run_id ?? "<run_id>"}`,
        since: taskMeta.get(t.task_id)?.since ?? now.toISOString(),
      })),
  ];

  const timeline = [...effective]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, 50)
    .map((e) => ({ seq: e.seq, ts: e.ts, label: timelineLabel(e), event: e.event, task_id: e.task_id }));

  const shipped = Object.values(board.tasks).filter((t) => t.status === "released").length;
  const firstPassOutcomes = [...firstVerify.values()];
  const firstPassRate = firstPassOutcomes.length === 0 ? null : firstPassOutcomes.filter((x) => x === "pass").length / firstPassOutcomes.length;

  return {
    factory: cfg.name,
    seq: effective[effective.length - 1]?.seq ?? 0,
    state_version: board.state_version,
    last_event_ts: effective[effective.length - 1]?.ts ?? null,
    reset: false,
    stages,
    gates: [
      { id: "approve_plan", waiting: approveWaiting },
      { id: "founder_release", waiting: founderWaiting },
    ],
    tokens: tokens.sort((a, b) => a.task_id.localeCompare(b.task_id)),
    needs_you: needsYou,
    timeline,
    stats: {
      shipped,
      median_build_ms: median(buildDurations),
      median_verify_ms: median(verifyDurations),
      first_pass_rate: firstPassRate,
    },
  };
}
