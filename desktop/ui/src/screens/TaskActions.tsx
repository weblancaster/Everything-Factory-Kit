import { normalizeError, planIdOf, requeueArgv, taskActionsFor, unblockArgv, type ActionError, type ItemRef, type TaskAction } from "@/actions";
import { CancelTask, QuickAction, ReleaseTask, type ActionsCtx } from "./NeedsYouActions";

/** The actions the CLI accepts in this state, minus the ones a pending decision already offers on the page. */
export const visibleTaskActions = (status: string, skip?: TaskAction[]): TaskAction[] => taskActionsFor(status).filter((a) => !skip?.includes(a));

/** Only the actions the CLI accepts in this task state (see `taskActionsFor`). */
export function TaskActions({ ctx, taskId, status, skip }: { ctx: ActionsCtx; taskId: string; status: string; skip?: TaskAction[] }) {
  const actions = visibleTaskActions(status, skip);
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

/** `plan:<id>`, `plan-blocked:<id>` and bare plan ids all resolve to the plan id `plan show` takes. */
export { planIdOf };

/** What a non-task, non-plan item is: its kind and id. */
export function ItemSheetBody({ item }: { item: ItemRef }) {
  return <p className="m-0 text-label text-ink-2">{`${item.kind} · ${item.id}`}</p>;
}
