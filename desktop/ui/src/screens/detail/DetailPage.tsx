// Rule: a task, plan or Needs-you decision opens as its own page inside the app shell, with Back and
// Previous / Next through the list it came from, and its CTAs above the right card. There is no detail drawer.
import type { ReactNode } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ds/Button";
import type { Neighbours } from "@/detailNav";
import { ErrorLine } from "../NeedsYouActions";
import { Loading, PlanContextSection, PlanMeta, PlanReviewSection, PlanTasksSection, TaskDescription, TaskHead, TaskPlanSection } from "../Detail";
import { PlanProgress } from "../plan/PlanProgress";
import type { PlanLive } from "../plan/usePlanLive";
import { TaskLifecycle } from "../task/TaskLifecycle";
import type { TaskLive } from "../task/useTaskLive";

/** "3 of 12"; "Not in this list now" once the item left the list (or is not in it); "" while nothing is known yet. */
export const positionLabel = (n: Neighbours): string => (n.moved ? "Not in this list now" : n.index < 0 ? "" : `${n.index + 1} of ${n.list.length}`);

export function DetailPager({ nav, onPrev, onNext }: { nav: Neighbours; onPrev: () => void; onNext: () => void }) {
  return (
    <nav aria-label="Previous and next" data-pager className="flex items-center gap-2">
      <Button size="sm" variant="secondary" disabled={!nav.prev} onClick={onPrev}><ChevronLeft aria-hidden="true" className="stroke-icon size-4" />Previous</Button>
      <span aria-live="polite" title="Previous: k · Next: j" className="text-label tabular-nums text-ink-2">{positionLabel(nav)}</span>
      <Button size="sm" variant="secondary" disabled={!nav.next} onClick={onNext}>Next<ChevronRight aria-hidden="true" className="stroke-icon size-4" /></Button>
    </nav>
  );
}

export function DetailTopBar({ backLabel, onBack, pager }: { backLabel: string; onBack: () => void; pager?: ReactNode }) {
  return (
    <div data-detail-topbar className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <Button size="sm" variant="ghost" onClick={onBack}><ArrowLeft aria-hidden="true" className="stroke-icon size-4" />Back<span className="sr-only">{backLabel.slice("Back".length)}</span></Button>
      {pager}
    </div>
  );
}

export const Card = ({ children }: { children: ReactNode }) => <div className="flex min-w-0 flex-col gap-4 rounded-lg bg-card p-6 shadow-1">{children}</div>;

/**
 * Page frame: top bar, header (kicker, title, meta), then main (2/3) and a right column (1/3) from xl whose CTAs
 * sit above the right card. Below xl it is one column and the CTAs come first (`order-first`), then main, then the card.
 * The right column wrapper is `contents` below xl so its children join the one-column grid.
 */
export function PageFrame({ top, kicker, title, meta, actions, main, aside, asideLabel }: {
  top: ReactNode; kicker: string; title: string; meta?: ReactNode; actions?: ReactNode; main: ReactNode; aside?: ReactNode; asideLabel?: string;
}) {
  const side = !!actions || !!aside;
  return (
    <div data-detail-page className="flex min-w-0 flex-col gap-6 text-ink">
      {top}
      <header className="flex min-w-0 flex-col gap-2">
        <p className="m-0 truncate text-caption text-ink-2">{kicker}</p>
        <h1 id="detail-title" tabIndex={-1} className="m-0 break-words text-title leading-tight font-semibold tracking-tight text-ink focus:outline-none">{title}</h1>
        {meta}
      </header>
      <div className="grid min-w-0 grid-cols-1 items-start gap-6 xl:grid-cols-3">
        <div className={side ? "flex min-w-0 flex-col gap-6 xl:col-span-2" : "flex min-w-0 flex-col gap-6 xl:col-span-3"}><Card>{main}</Card></div>
        {side && (
          <div data-detail-side className="contents xl:flex xl:min-w-0 xl:flex-col xl:gap-6">
            {actions && <div data-detail-actions className="order-first flex min-w-0 flex-col items-start gap-2 xl:order-none">{actions}</div>}
            {aside && <aside aria-label={asideLabel} className="flex min-w-0 flex-col gap-6"><Card>{aside}</Card></aside>}
          </div>
        )}
      </div>
    </div>
  );
}

export function TaskPageView({ taskId, title, live, top, actions, onOpenPlan, onOpenTask }: {
  taskId: string; title: string; live: TaskLive; top: ReactNode; actions?: ReactNode;
  onOpenPlan?: (planId: string) => void; onOpenTask?: (taskId: string) => void;
}) {
  const kicker = `Task · ${taskId}`;
  const show = live.show;
  // Loading and error keep the CTAs (a pending decision's buttons don't need `task show`) and offer Retry.
  if (show.status === "loading") return <PageFrame top={top} kicker={kicker} title={title} actions={actions} main={<Loading what="task" />} />;
  if (show.status === "error") return <PageFrame top={top} kicker={kicker} title={title} actions={actions} main={<><ErrorLine error={show.error} /><div><Button size="sm" onClick={live.reload}>Retry</Button></div></>} />;
  const t = show.data;
  return (
    <PageFrame top={top} kicker={kicker} title={title} meta={<TaskHead t={t} />} actions={actions}
      main={<TaskLifecycle t={t} live={live} />}
      asideLabel="Task details"
      aside={<><TaskDescription t={t} /><TaskPlanSection t={t} onOpenPlan={onOpenPlan} onOpenTask={onOpenTask} /></>} />
  );
}

export function PlanPageView({ planId, title, live, revising, top, actions, onOpenTask }: {
  planId: string; title: string; live: PlanLive; revising?: boolean; top: ReactNode; actions?: ReactNode; onOpenTask?: (taskId: string) => void;
}) {
  const kicker = `Plan · ${planId}`;
  const plan = live.plan;
  if (plan.status === "loading") return <PageFrame top={top} kicker={kicker} title={title} actions={actions} main={<Loading what="plan" />} />;
  // PLAN_NOT_FOUND is normal while a planner drafts the plan; with no planner task the id is unknown: show the error.
  if (plan.status === "error" && (plan.error.code !== "PLAN_NOT_FOUND" || !live.planner)) return <PageFrame top={top} kicker={kicker} title={title} actions={actions} main={<ErrorLine error={plan.error} />} />;
  const p = plan.status === "ready" ? plan.data : null;
  return (
    <PageFrame top={top} kicker={kicker} title={title} meta={p ? <PlanMeta p={p} /> : undefined} actions={actions}
      main={<><PlanProgress live={live} revising={revising} onOpenTask={onOpenTask} />{p && <PlanTasksSection p={p} onOpenTask={onOpenTask} />}</>}
      asideLabel="Plan details"
      aside={p ? <><PlanContextSection p={p} /><PlanReviewSection p={p} revising={revising} /></> : undefined} />
  );
}
