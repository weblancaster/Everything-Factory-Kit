import { Button } from "@/components/ds/Button";
import { SlideOver } from "@/components/shell/SlideOver";
import { releaseView, type SlideEntry } from "@/inbox";
import type { Overview, OverviewItem } from "@/overview";
import { decisionParts, type DecisionActions, type DecisionDetails } from "./DecisionPane";
import { PlanFull, TaskFull } from "./Detail";
import { PlanProgress } from "./plan/PlanProgress";
import type { PlanLive } from "./plan/usePlanLive";
import type { TaskLive } from "./task/useTaskLive";

/**
 * The Inbox's one slide-over: the open decision, or a plan opened from a chip / "Open plan".
 * One SlideOver stays mounted while the stack changes, so focus returns to the opening row on close.
 */
export function InboxPanel({ data, now, stack, decision, details, actions, planLive, taskLive, onClose, onBack, onOpenPlan, onOpenTask, onOpenDecision }: {
  data: Overview;
  now: Date;
  stack: SlideEntry[];
  decision: OverviewItem | null;
  details: DecisionDetails;
  actions: DecisionActions;
  /** The plan on top of the stack (its `plan show`, planner and reviewer). */
  planLive: PlanLive;
  /** The task on top of the stack, opened from a plan's queue. */
  taskLive: TaskLive | null;
  onClose: () => void;
  onBack: () => void;
  onOpenPlan: (planId: string) => void;
  onOpenTask: (taskId: string) => void;
  onOpenDecision: (id: string) => void;
}) {
  const top = stack[stack.length - 1];
  if (!top) return null;
  const back = stack.length > 1 ? <Button onClick={onBack}>{stack[stack.length - 2].type === "plan" ? "Back to plan" : "Back to task"}</Button> : null;
  if (top.type === "task") {
    return (
      <SlideOver title={`Task ${top.id}`} footer={back ?? undefined} onClose={onClose}>
        {taskLive ? <TaskFull live={taskLive} onOpenPlan={onOpenPlan} /> : null}
      </SlideOver>
    );
  }
  if (top.type === "plan") {
    const plan = planLive.plan;
    const pending = data.off_path.find((b) => b.id === "needs_you")?.items.find((i) => i.id === `plan:${top.id}`);
    const title = plan.status === "ready" ? plan.data.title || top.id : data.plans?.[top.id]?.title || top.id;
    const revising = data.plans?.[top.id]?.status === "revising" || data.off_path.some((b) => b.items.some((i) => i.id === `plan-blocked:${top.id}` && i.status === "revising"));
    const footer = back || pending ? (
      <div className="flex gap-2">
        {pending && <Button variant="primary" className="flex-1" onClick={() => onOpenDecision(pending.id)}>Review approval…</Button>}
        {back}
      </div>
    ) : undefined;
    return (
      <SlideOver title={title} subtitle={<p className="m-0 truncate text-label text-ink-2">{`Plan · ${top.id}`}</p>} footer={footer} onClose={onClose}>
        <PlanProgress live={planLive} revising={revising} onOpenTask={onOpenTask} />
        <PlanFull show={plan} revising={revising} />
      </SlideOver>
    );
  }
  if (!decision) return null;
  const release = details.kind === "effect" && details.taskId.status === "ready" ? releaseView(data, details.taskId.data, now) : null;
  const p = decisionParts({ item: decision, details, actions, release, plans: data.plans, onOpenPlan });
  if (!p) return null;
  return <SlideOver title={p.title} subtitle={p.subtitle} footer={<>{p.footer}{back}</>} onClose={onClose}>{p.body}</SlideOver>;
}
