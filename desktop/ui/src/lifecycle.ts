// Task lifecycle for the task view: Queued → Building → Verifying → Release from `efk task show`,
// with the earlier attempts. Planner and plan-review tasks have no Release step. Pure: no React.
import type { TaskRun, TaskShow, TimelineEvent } from "@/actions";
import { fmtDuration, spanMs } from "@/time";

export type StageKey = "queued" | "building" | "verifying" | "release";
export type StepStatus = "done" | "running" | "error" | "human" | "pending";
/** `since` is the RFC 3339 start of a running step (the view ticks its duration). */
export type Step = { key: StageKey; status: StepStatus; title: string; detail: string; since?: string };
export type Attempt = { n: number; run: TaskRun; text: string };
export type TaskKind = "produce" | "plan" | "review";
export type Lifecycle = { kind: TaskKind; steps: Step[]; current: TaskRun | null; earlier: Attempt[]; done: number };

type Titles = Record<StageKey, Record<StepStatus, string>>;
const RELEASE = { pending: "Release", running: "Releasing", done: "Released", error: "Release blocked", human: "Ready to release" };
const QUEUED = { pending: "Queue", running: "Waiting for a worker", done: "Picked up", error: "Stopped in the queue", human: "Waiting for you" };
const TITLES: Record<TaskKind, Titles> = {
  produce: {
    queued: QUEUED,
    building: { pending: "Build", running: "Building", done: "Built", error: "Build failed", human: "Build needs you" },
    verifying: { pending: "Verify", running: "Running gates", done: "Gates passed", error: "Gates failed", human: "Gates need you" },
    release: RELEASE,
  },
  plan: {
    queued: QUEUED,
    building: { pending: "Draft the plan", running: "Drafting the plan", done: "Drafted the plan", error: "Drafting failed", human: "Drafting needs you" },
    verifying: { pending: "Check the draft", running: "Checking the draft", done: "Draft accepted", error: "Draft rejected", human: "Draft needs you" },
    release: RELEASE,
  },
  review: {
    queued: QUEUED,
    building: { pending: "Review the plan", running: "Reviewing the plan", done: "Reviewed the plan", error: "Review failed", human: "Review needs you" },
    verifying: { pending: "Record the review", running: "Recording the review", done: "Review recorded", error: "Review rejected", human: "Review needs you" },
    release: RELEASE,
  },
};

/** Block codes that park a passed task at release: board prParkCodes plus the dependency base checks. */
export const RELEASE_CODES = new Set(["PR_CONFLICT", "PR_SUPERSEDED", "PR_CLOSED", "PR_MERGED_OUTSIDE", "BASE_NOT_ALLOWED", "DEPENDENCY_BASE_UNKNOWN", "DEPENDENCY_BASE_MISMATCH"]);
/** Codes only `efk verify` records. */
const VERIFY_CODES = new Set(["BASELINE_RED", "GATES_EMPTY", "BASE_CONFLICT_UNRESOLVED", "PLAN_TOUCHED_REPO"]);
/** Events after which a task waits in the queue again. */
export const REQUEUES = new Set(["task_queued", "requeued", "unblocked", "claim_expired", "result_invalid"]);
export const VERDICTS = new Set(["verified_pass", "verified_fail", "blocked", "blocked_human", "result_invalid", "claim_expired", "task_cancelled"]);
const OUTCOME_TEXT: Record<string, string> = {
  verified_pass: "Gates passed", verified_fail: "Gates failed", requeued: "Retried", blocked: "Blocked", blocked_human: "Needed you",
  claim_expired: "The worker's claim expired", unblocked: "Unblocked by you", result_invalid: "The result was invalid", task_cancelled: "Cancelled", claimed: "Running", submitted: "Verifying",
};

export function taskKind(t: Pick<TaskShow, "id" | "stage">): TaskKind {
  if (t.stage === "PLAN_REVIEW" || t.id.endsWith(".plan-review")) return "review";
  if (t.stage === "PLAN" || t.id.endsWith(".plan")) return "plan";
  return "produce";
}

export const runEvents = (t: TaskShow, runId: string): TimelineEvent[] => (t.events ?? []).filter((e) => e.run_id === runId);
export const lastAt = (evs: TimelineEvent[], types: Set<string> | string): string | undefined =>
  [...evs].reverse().find((e) => (typeof types === "string" ? e.type === types : types.has(e.type)))?.at;
/** Events that end a run: its verdict, or a requeue without one (NO_RESULT). */
const RUN_ENDS = new Set([...VERDICTS, "requeued"]);

/** A run's events: the task timeline from its claim up to the next claim (any run id, or none); its own events when the claim is missing. */
function runWindow(t: TaskShow, run: TaskRun): TimelineEvent[] {
  const all = t.events ?? [];
  const c = all.findIndex((e) => e.type === "claimed" && e.run_id === run.run_id);
  if (c < 0) return runEvents(t, run.run_id);
  const next = all.findIndex((e, i) => i > c && e.type === "claimed");
  return all.slice(c + 1, next < 0 ? all.length : next);
}

/**
 * A run's working time: build = claim → its submit (no submit: the event that ended it); verify = submit → the
 * first verdict after it. Only the first end counts: later events (a release park, a cancel) are waiting, not
 * work. `now` closes the stage the current run is still in.
 */
export function runWork(t: TaskShow, run: TaskRun, now: string): { build: number | null; verify: number | null; submittedAt?: string; verdictAt?: string } {
  const evs = runWindow(t, run);
  const s = evs.findIndex((e) => e.type === "submitted");
  const submittedAt = s < 0 ? undefined : evs[s].at;
  const verdictAt = evs.slice(s < 0 ? 0 : s + 1).find((e) => RUN_ENDS.has(e.type))?.at;
  const live = run === t.runs[t.runs.length - 1];
  const build = spanMs(run.started_at, submittedAt ?? verdictAt ?? (live && t.status === "claimed" ? now : undefined));
  const verify = submittedAt ? spanMs(submittedAt, verdictAt ?? (live && t.status === "submitted" ? now : undefined)) : null;
  return { build, verify, submittedAt, verdictAt };
}

const add = (acc: number | null, ms: number | null) => (ms === null ? acc : (acc ?? 0) + ms);
/** Build and verify time summed over every attempt; null when no attempt has a known span. */
export function taskWork(t: TaskShow, now: string): { build: number | null; verify: number | null; total: number | null } {
  let build: number | null = null;
  let verify: number | null = null;
  for (const r of t.runs ?? []) {
    const w = runWork(t, r, now);
    build = add(build, w.build);
    verify = add(verify, w.verify);
  }
  return { build, verify, total: build === null && verify === null ? null : (build ?? 0) + (verify ?? 0) };
}

const failedGates = (run: TaskRun): string[] => Object.entries(run.gate_codes ?? {}).filter(([, c]) => c !== 0).map(([g]) => g).sort();

/** One line for an attempt: failed gates, else its error code, else its last event. */
export function attemptText(run: TaskRun): string {
  const failed = failedGates(run);
  if (failed.length) return `Gates failed: ${failed.join(", ")}`;
  if (run.error_code) return `${OUTCOME_TEXT[run.outcome] ?? run.outcome} · ${run.error_code}`;
  return OUTCOME_TEXT[run.outcome] ?? run.outcome;
}

/** This plan's dependencies of t that are not released yet (other plans' states are unknown here). */
export function waitingOn(t: TaskShow): string[] {
  const p = t.plan;
  if (!p) return [];
  const deps = p.task_list?.find((x) => `${p.id}.${x.id}` === t.id)?.depends_on ?? [];
  return deps.filter((d) => d.startsWith(`${p.id}.`) && p.tasks?.[d.slice(p.id.length + 1)] !== "released");
}

/** The stage a stopped task (blocked, needs you, cancelled) stopped in. */
function stoppedAt(t: TaskShow, run: TaskRun | null, kind: TaskKind): StageKey {
  if (kind === "produce" && RELEASE_CODES.has(t.last_error)) return "release";
  if (!run) return "queued";
  if (run.outcome === "verified_pass") return kind === "produce" ? "release" : "verifying";
  const submitted = runEvents(t, run.run_id).some((e) => e.type === "submitted");
  if (submitted || run.gate_codes || VERIFY_CODES.has(run.error_code ?? "") || run.outcome === "verified_fail" || run.outcome === "submitted") return "verifying";
  return "building";
}

/** Where the task is now and in what state; `at` is null when every step is done. */
function position(t: TaskShow, current: TaskRun | null, kind: TaskKind): { at: StageKey | null; status: StepStatus } {
  switch (t.status) {
    case "queued":
      return { at: "queued", status: "running" };
    case "claimed":
      return { at: "building", status: "running" };
    case "submitted":
      return { at: "verifying", status: "running" };
    case "verified_fail":
      return { at: "verifying", status: "error" };
    case "verified_pass":
      // Like the overview's `release:` row: a passed task waits on `efk release` (autonomous plans release it within a daemon tick).
      return kind === "produce" ? { at: "release", status: "human" } : { at: null, status: "done" };
    case "released":
      return { at: null, status: "done" };
    case "blocked":
    case "cancelled":
      return { at: stoppedAt(t, current, kind), status: "error" };
    case "blocked_human":
      return { at: stoppedAt(t, current, kind), status: "human" };
    default:
      return { at: "queued", status: "pending" };
  }
}

function detailOf(t: TaskShow, key: StageKey, status: StepStatus, current: TaskRun | null, now: string, attempt: number): { detail: string; since?: string } {
  const claimAt = current?.started_at;
  const { submittedAt, verdictAt } = current ? runWork(t, current, now) : { submittedAt: undefined, verdictAt: undefined };
  const reason = t.last_error || t.last_message || "";
  const stopped = (fallback: string) => (status === "error" || status === "human" ? reason || fallback : fallback);
  if (key === "queued") {
    const all = t.events ?? [];
    const waiting = waitingOn(t);
    if (status === "running" && waiting.length) return { detail: waiting.length === 1 ? waiting[0] : `${waiting.length} tasks` };
    const claimIdx = current ? all.findIndex((e) => e.type === "claimed" && e.run_id === current.run_id) : all.length;
    const queuedAt = lastAt(all.slice(0, claimIdx < 0 ? all.length : claimIdx), REQUEUES);
    if (status === "running") {
      const waiting = fmtDuration(spanMs(queuedAt, now));
      return { detail: [attempt > 1 ? `Attempt ${attempt}` : "", waiting && `for ${waiting}`].filter(Boolean).join(" · "), since: queuedAt };
    }
    const waited = fmtDuration(spanMs(queuedAt, claimAt));
    if (status === "done") return { detail: waited && `waited ${waited}` };
    return { detail: stopped("") };
  }
  if (key === "building") {
    if (status === "running") return { detail: fmtDuration(spanMs(claimAt, now)), since: claimAt };
    if (status === "done") return { detail: fmtDuration(spanMs(claimAt, submittedAt)) };
    return { detail: stopped(current ? attemptText(current) : "") };
  }
  if (key === "verifying") {
    if (status === "running") return { detail: fmtDuration(spanMs(submittedAt, now)), since: submittedAt };
    if (status === "done") return { detail: fmtDuration(spanMs(submittedAt, verdictAt)) };
    if (status === "error" && current && failedGates(current).length) return { detail: failedGates(current).join(", ") };
    return { detail: stopped("") };
  }
  if (status === "done") return { detail: [t.pr ? `PR #${t.pr}` : "", t.released_base ? `into ${t.released_base}` : ""].filter(Boolean).join(" · ") };
  if (status === "human" && t.status === "verified_pass") return { detail: t.pr ? `PR #${t.pr}` : "Waiting for you" };
  return { detail: stopped("") };
}

/** The task's lifecycle. `now` is an RFC 3339 time for running durations. */
export function taskLifecycle(t: TaskShow, now: string): Lifecycle {
  const kind = taskKind(t);
  const keys: StageKey[] = kind === "produce" ? ["queued", "building", "verifying", "release"] : ["queued", "building", "verifying"];
  const runs = t.runs ?? [];
  const current = t.status === "queued" ? null : (runs[runs.length - 1] ?? null);
  const earlierRuns = current ? runs.slice(0, -1) : runs;
  const pos = position(t, current, kind);
  const atIdx = pos.at === null ? keys.length : keys.indexOf(pos.at);
  const attempt = runs.length + (current ? 0 : 1);
  const steps: Step[] = keys.map((key, i) => {
    const status: StepStatus = i < atIdx ? "done" : i === atIdx ? pos.status : "pending";
    let title = TITLES[kind][key][status];
    if (key === "queued" && status === "running" && waitingOn(t).length) title = "Waiting on dependencies";
    if (t.status === "cancelled" && i === atIdx) title = "Cancelled";
    if (key === "release" && status === "human" && t.status === "blocked_human") title = "Release needs you";
    return { key, status, title, ...detailOf(t, key, status, current, now, attempt) };
  });
  return {
    kind,
    steps,
    current,
    earlier: earlierRuns.map((run, i) => ({ n: i + 1, run, text: attemptText(run) })),
    done: steps.filter((s) => s.status === "done").length,
  };
}
