// The plan's progress as a Trace (shadcn AI Elements Plan + Queue + Subagent patterns): Draft →
// Review → Your approval → Tasks. The planner and reviewer open to their own runs; Tasks opens to
// the plan's queue, each task one click from its own view.
import type { ReactNode } from "react";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { Trace } from "@/components/ui/trace";
import { planLifecycle, type PlanStep, type PlanTaskRow } from "@/planLifecycle";
import { recentStatus } from "@/time";
import { ErrorLine } from "../NeedsYouActions";
import { announceOf, RefreshNote, StepRow, TaskTrace } from "../task/TaskLifecycle";
import type { TaskLive } from "../task/useTaskLive";
import type { PlanLive } from "./usePlanLive";

/** A planner or reviewer task, nested: its own steps and log. */
function Subtask({ live }: { live: TaskLive | null }) {
  if (!live) return null;
  if (live.show.status === "loading") return <p className="m-0 text-label text-ink-2">Loading…</p>;
  if (live.show.status === "error") return <ErrorLine error={live.show.error} />;
  return <TaskTrace t={live.show.data} live={live} />;
}

/** AI Elements "Queue": what is left, then what is done. */
function PlanQueue({ rows, onOpenTask }: { rows: PlanTaskRow[]; onOpenTask?: (taskId: string) => void }) {
  const left = rows.filter((r) => !r.done);
  const done = rows.filter((r) => r.done);
  const group = (label: string, list: PlanTaskRow[]) =>
    list.length > 0 && (
      <div className="flex flex-col gap-1">
        <p className="m-0 text-caption text-ink-2">{`${label} · ${list.length}`}</p>
        <ul aria-label={label} className="m-0 flex flex-col gap-0.5 p-0">
          {list.map((r) => {
            const body = (
              <>
                <StatusIcon status={r.status ? recentStatus(r.status).status : "pending"} />
                <span className="min-w-0 flex-1 truncate text-label text-ink">{r.title}</span>
                <span className="shrink-0 text-caption text-ink-2">{r.label}</span>
              </>
            );
            return (
              <li key={r.id} className="list-none">
                {onOpenTask ? (
                  <button type="button" onClick={() => onOpenTask(r.id)} title={r.id} className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-1 py-1 text-left hover:bg-panel focus-visible:outline-2 focus-visible:outline-focus">
                    {body}
                  </button>
                ) : (
                  <div title={r.id} className="flex min-w-0 items-center gap-2 px-1 py-1">{body}</div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );
  return (
    <div className="flex flex-col gap-3">
      {group("Left", left)}
      {group("Done", done)}
    </div>
  );
}

/** A step not started yet whose planner or reviewer read failed: shown as an error, open, so the failure is not hidden. */
function failedRead(step: PlanStep, live: PlanLive): boolean {
  const sub = step.key === "draft" ? live.planner : step.key === "review" ? live.review : null;
  return step.status === "pending" && sub?.show.status === "error";
}
function body(step: PlanStep, live: PlanLive, rows: PlanTaskRow[], onOpenTask?: (id: string) => void): ReactNode {
  if (step.status === "pending") return null;
  if (step.key === "draft") return live.planner ? <Subtask live={live.planner} /> : null;
  if (step.key === "review") return live.review ? <Subtask live={live.review} /> : null;
  if (step.key === "tasks") return rows.length ? <PlanQueue rows={rows} onOpenTask={onOpenTask} /> : null;
  return null;
}

/** Plan progress. `revising`: a `plan revise` planner is live for this plan. */
export function PlanProgress({ live, revising, onOpenTask }: { live: PlanLive; revising?: boolean; onOpenTask?: (taskId: string) => void }) {
  const plan = live.plan.status === "ready" ? live.plan.data : null;
  if (live.plan.status === "loading") return null;
  if (live.plan.status === "error" && live.plan.error.code !== "PLAN_NOT_FOUND") return <ErrorLine error={live.plan.error} />;
  const ready = (l: TaskLive | null) => (l && l.show.status === "ready" ? l.show.data : null);
  const l = planLifecycle({ plan, planner: ready(live.planner), review: ready(live.review), now: live.now, revising });
  return (
    <section aria-label="Plan progress" className="flex flex-col gap-3 border-b border-line pb-4 last:border-b-0 last:pb-0">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="m-0 text-label font-semibold text-ink">Progress</h3>
        <span className="text-caption text-ink-2 tabular-nums">{`${l.done} of ${l.steps.length} steps`}</span>
      </div>
      <p aria-live="polite" className="sr-only">{announceOf(l.steps)}</p>
      <RefreshNote error={live.refreshError} />
      <Trace>
        {l.steps.map((step) => {
          const s = failedRead(step, live) ? { ...step, status: "error" as const } : step;
          return <StepRow key={`${s.key}:${s.status}`} step={s} body={body(s, live, l.tasks, onOpenTask)} />;
        })}
      </Trace>
    </section>
  );
}
