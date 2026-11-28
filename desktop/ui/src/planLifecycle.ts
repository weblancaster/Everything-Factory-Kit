// Plan lifecycle for the planning view: Draft → Review → Your approval → Tasks, from `efk plan show`
// and the planner (`ask-<id>.plan`) and reviewer (`<id>.plan-review`) tasks. Pure: no React.
import type { PlanShow, TaskShow } from "@/actions";
import { taskLifecycle, taskWork, type StepStatus } from "@/lifecycle";
import { fmtDuration, recentStatus, spanMs } from "@/time";

export type PlanStepKey = "draft" | "review" | "approval" | "tasks";
export type PlanStep = { key: PlanStepKey; status: StepStatus; title: string; detail: string };
export type PlanTaskRow = { id: string; title: string; status: string | null; label: string; done: boolean };
export type PlanLifecycle = { steps: PlanStep[]; done: number; tasks: PlanTaskRow[] };

export const plannerTaskId = (planId: string) => `ask-${planId}.plan`;
export const reviewTaskId = (planId: string) => `${planId}.plan-review`;

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const lastAt = (p: PlanShow | null, type: string) => [...(p?.events ?? [])].reverse().find((e) => e.type === type)?.at;

/** The planner task as one step: its current stage's state and words. */
function draftStep(planner: TaskShow | null, plan: PlanShow | null, now: string): PlanStep {
  if (!planner) {
    return plan ? { key: "draft", status: "done", title: plan.origin === "planner" ? "Drafted the plan" : "Plan added", detail: "" } : { key: "draft", status: "pending", title: "Draft the plan", detail: "" };
  }
  const l = taskLifecycle(planner, now);
  const cur = l.steps.find((s) => s.status !== "done") ?? l.steps[l.steps.length - 1];
  if (l.done === l.steps.length || plan) {
    return { key: "draft", status: "done", title: "Drafted the plan", detail: fmtDuration(taskWork(planner, now).total) };
  }
  return { key: "draft", status: cur.status, title: cur.key === "queued" && cur.status === "running" ? "Waiting for the planner" : cur.title, detail: cur.detail };
}

function reviewStep(plan: PlanShow | null, review: TaskShow | null, now: string, revising: boolean): PlanStep {
  const r = plan?.review;
  if (!plan) return { key: "review", status: "pending", title: "Review", detail: "" };
  if (revising) return { key: "review", status: "running", title: "Revising the plan", detail: plan.revision ? `revision ${plan.revision + 1}` : "" };
  if (r?.verdict === "PASS") return { key: "review", status: "done", title: "Review passed", detail: [plural(r.blocker_count ?? 0, "blocker"), plural(r.note_count ?? 0, "note")].join(" · ") };
  if (r?.verdict === "BLOCK") return { key: "review", status: "human", title: "Review blocked", detail: plural(r.blocker_count ?? 0, "blocker") };
  if (review && review.status !== "released" && review.status !== "verified_pass") {
    const s = taskLifecycle(review, now).steps.find((x) => x.status !== "done");
    if (s) return { key: "review", status: s.status, title: s.status === "running" ? (s.key === "queued" ? "Waiting for the reviewer" : "Reviewing") : s.title, detail: s.detail };
  }
  if (plan.status === "approved" && !r) return { key: "review", status: "done", title: "No review", detail: "added by you" };
  return { key: "review", status: "pending", title: "Review", detail: "" };
}

/** How long the plan waited for you: its last review (or its draft) → your approval; → now while a PASS waits; else null. */
export function approvalWaitMs(plan: PlanShow | null, now: string): number | null {
  const ready = [...(plan?.events ?? [])].reverse().find((e) => e.type === "plan_reviewed" || e.type === "plan_revised" || e.type === "plan_added")?.at;
  if (plan?.status === "approved") return spanMs(ready, lastAt(plan, "plan_approved"));
  if (plan?.status !== "rejected" && plan?.review?.verdict === "PASS") return spanMs(ready, now);
  return null;
}

function approvalStep(plan: PlanShow | null, now: string): PlanStep {
  const s = plan?.status;
  if (s === "approved") {
    const waited = fmtDuration(approvalWaitMs(plan, now));
    return { key: "approval", status: "done", title: "Approved", detail: [waited && `after ${waited}`, plan?.autonomous ? "runs on its own" : ""].filter(Boolean).join(" · ") };
  }
  if (s === "rejected") return { key: "approval", status: "error", title: "Rejected", detail: "" };
  if (plan?.review?.verdict === "PASS") {
    const waiting = fmtDuration(approvalWaitMs(plan, now));
    return { key: "approval", status: "human", title: "Waiting for your approval", detail: waiting && `for ${waiting}` };
  }
  return { key: "approval", status: "pending", title: "Your approval", detail: "" };
}

/** Each plan task with its board state, in plan order. */
export function planTaskRows(plan: PlanShow | null): PlanTaskRow[] {
  if (!plan) return [];
  return plan.plan.tasks.map((t) => {
    const status = plan.tasks?.[t.id] ?? null;
    return { id: `${plan.plan.id}.${t.id}`, title: (t.description ?? "").split("\n")[0] || t.id, status, label: status ? recentStatus(status).label : "Not queued", done: status === "released" };
  });
}

function tasksStep(plan: PlanShow | null, rows: PlanTaskRow[]): PlanStep {
  const n = rows.length;
  if (plan?.status !== "approved") return { key: "tasks", status: "pending", title: n ? `Run ${plural(n, "task")}` : "Run the tasks", detail: "" };
  const released = rows.filter((r) => r.done).length;
  const of = `${released} of ${n} released`;
  if (released === n) return { key: "tasks", status: "done", title: n === 1 ? "Task released" : `All ${n} tasks released`, detail: "" };
  const need = rows.filter((r) => r.status === "blocked_human").length;
  if (need) return { key: "tasks", status: "human", title: `${plural(need, "task")} need${need === 1 ? "s" : ""} you`, detail: of };
  if (rows.some((r) => r.status === "blocked")) return { key: "tasks", status: "error", title: "A task is blocked", detail: of };
  return { key: "tasks", status: "running", title: "Running the tasks", detail: of };
}

/** `revising`: a `plan revise` planner is live (overview plans[id].status === "revising"). */
export function planLifecycle(p: { plan: PlanShow | null; planner: TaskShow | null; review: TaskShow | null; now: string; revising?: boolean }): PlanLifecycle {
  const tasks = planTaskRows(p.plan);
  const steps = [draftStep(p.planner, p.plan, p.now), reviewStep(p.plan, p.review, p.now, p.revising ?? false), approvalStep(p.plan, p.now), tasksStep(p.plan, tasks)];
  return { steps, done: steps.filter((s) => s.status === "done").length, tasks };
}
