import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { SlideOver } from "@/components/shell/SlideOver";
import { Button } from "@/components/ds/Button";
import { Spinner } from "@/components/ds/Spinner";
import {
  createReleaseFlow, createRunner, normalizeError, planIdOf, planShowArgv, requeueArgv, taskActionsFor, unblockArgv,
  type ActionError, type ItemRef, type PlanShow, type TaskAction,
} from "@/actions";
import { TaskFull } from "./Detail";
import type { DrawerSnapshot } from "./overviewLayout";
import { useTaskLive, type TaskLive } from "./task/useTaskLive";
import { CancelTask, ErrorLine, ItemActions, PlanDetails, QuickAction, ReleaseTask, hasItemActions, useStore, type ActionsCtx } from "./NeedsYouActions";

/** Only the actions the CLI accepts in this task state (see `taskActionsFor`). */
export function TaskActions({ ctx, taskId, status, skip }: { ctx: ActionsCtx; taskId: string; status: string; skip?: TaskAction[] }) {
  const actions = taskActionsFor(status).filter((a) => !skip?.includes(a));
  return (
    <>
      {actions.includes("requeue") && <QuickAction ctx={ctx} label="Requeue" argv={requeueArgv(taskId)} />}
      {actions.includes("unblock") && <QuickAction ctx={ctx} label="Unblock" argv={unblockArgv({ id: taskId, kind: "task", title: taskId })} />}
      {actions.includes("release") && <ReleaseTask ctx={ctx} taskId={taskId} />}
      {actions.includes("cancel") && <CancelTask ctx={ctx} taskId={taskId} status={status} />}
    </>
  );
}

export type Load<T> = { status: "loading" } | { status: "error"; error: ActionError } | { status: "ready"; data: T };

export const toLoad = <T,>(q: { isPending: boolean; error: unknown; data?: T }): Load<T> =>
  q.error ? { status: "error", error: normalizeError(q.error) } : q.data !== undefined ? { status: "ready", data: q.data } : { status: "loading" };

/** Compact title/PR summary shown above the task details when the caller has a board snapshot. */
export function SnapshotSummary({ snap }: { snap: DrawerSnapshot }) {
  return (
    <div data-drawer-snapshot className="flex flex-col gap-0.5">
      <p className="m-0 text-body font-medium text-ink">{snap.title || snap.id}</p>
      <p className="m-0 text-label text-ink-2">{`${snap.id} · plan ${snap.planId || "none"} · ${snap.pr !== null ? `PR #${snap.pr}` : "no PR"}`}</p>
    </div>
  );
}

/**
 * Rule: details (read: task, plan, item, routine, config diff) open in the right-edge SlideOver, with
 * one panel scroll area (code/log <pre> blocks are the only inner scrollers) and state actions in the
 * sticky footer. A quick decision (approve, cancel, revise, confirm) uses the centered Modal instead.
 */
export function TaskDrawer({ ctx, taskId, status, onClose, snapshot }: { ctx: ActionsCtx; taskId: string; status: string; onClose: () => void; snapshot?: DrawerSnapshot }) {
  const live = useTaskLive(ctx, taskId, { statusHint: status });
  return <TaskDrawerView ctx={ctx} taskId={taskId} status={status} live={live} onClose={onClose} snapshot={snapshot} />;
}

/** The task SlideOver for given live data: previews render it with a static TaskLive. */
export function TaskDrawerView({ ctx, taskId, status, live, onClose, snapshot }: { ctx: ActionsCtx; taskId: string; status: string; live: TaskLive; onClose: () => void; snapshot?: DrawerSnapshot }) {
  const liveStatus = live.show.status === "ready" ? live.show.data.status : status;
  const hasActions = taskActionsFor(liveStatus).length > 0;
  return (
    <SlideOver title={`Task ${taskId}`} onClose={onClose} footer={hasActions ? <div className="flex flex-wrap items-center justify-end gap-2"><TaskActions ctx={ctx} taskId={taskId} status={liveStatus} /></div> : undefined}>
      {snapshot && <SnapshotSummary snap={snapshot} />}
      <TaskFull live={live} />
    </SlideOver>
  );
}

/** The Board row's trailing controls: Details (opens the drawer) plus the state's actions. */
export function TaskRowControls({ ctx, taskId, status }: { ctx: ActionsCtx; taskId: string; status: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>Details</Button>
      <TaskActions ctx={ctx} taskId={taskId} status={status} />
      {open && <TaskDrawer ctx={ctx} taskId={taskId} status={status} onClose={() => setOpen(false)} />}
    </>
  );
}

/** `plan:<id>`, `plan-blocked:<id>` and bare plan ids all resolve to the plan id `plan show` takes. */
export { planIdOf };

/** Plan body for a `plan show` result: loading, error, or the plan details. */
export function PlanDrawerBody({ show }: { show: { isPending: boolean; error: unknown; data?: PlanShow } }) {
  return show.isPending ? (
    <p role="status" className="m-0 flex items-center gap-2 text-body text-ink-2"><Spinner size="sm" decorative />Loading plan</p>
  ) : show.error ? (
    <ErrorLine error={normalizeError(show.error)} />
  ) : show.data ? (
    <PlanDetails show={show.data} />
  ) : null;
}

/** Read-only plan sheet (`plan show`), with the item's actions when it is waiting on the human. */
function PlanDrawer({ ctx, item, onClose, withActions }: { ctx: ActionsCtx; item: ItemRef; onClose: () => void; withActions?: boolean }) {
  const pid = planIdOf(item.id);
  const show = useQuery({ queryKey: ["plan-show", ctx.factory, pid], queryFn: () => ctx.call("run_action", { id: ctx.factory, argv: planShowArgv(pid) }) as Promise<PlanShow> });
  return (
    <SlideOver title={`Plan ${pid}`} onClose={onClose} footer={withActions && hasItemActions(item) ? <div className="flex flex-wrap items-center justify-end gap-2"><ItemActions ctx={ctx} item={item} /></div> : undefined}>
      <PlanDrawerBody show={show} />
    </SlideOver>
  );
}

/** What a non-task, non-plan item is: its kind and id. */
export function ItemSheetBody({ item }: { item: ItemRef }) {
  return <p className="m-0 text-label text-ink-2">{`${item.kind} · ${item.id}`}</p>;
}

/** Non-task, non-plan item (effect, config, killswitch, improve): what it is plus its actions. */
function ItemSheet({ ctx, item, onClose }: { ctx: ActionsCtx; item: ItemRef & { since?: string | null }; onClose: () => void }) {
  return (
    <SlideOver title={item.title || item.id} onClose={onClose} footer={hasItemActions(item) ? <div className="flex flex-wrap items-center justify-end gap-2"><ItemActions ctx={ctx} item={item} /></div> : undefined}>
      <ItemSheetBody item={item} />
    </SlideOver>
  );
}

/** Details for any overview item: tasks open the task drawer, plans the plan sheet, the rest a summary. */
export function ItemDrawer({ ctx, item, onClose, needsYou }: { ctx: ActionsCtx; item: ItemRef & { status: string }; onClose: () => void; needsYou?: boolean }) {
  if (item.kind === "task") return <TaskDrawer ctx={ctx} taskId={item.id} status={item.status} onClose={onClose} />;
  if (item.kind === "plan" || item.kind === "plan-blocked") return <PlanDrawer ctx={ctx} item={item} onClose={onClose} withActions={needsYou} />;
  return <ItemSheet ctx={ctx} item={item} onClose={onClose} />;
}
