import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ds/Badge";
import { SlideOver } from "@/components/shell/SlideOver";
import { Button } from "@/components/ds/Button";
import { Spinner } from "@/components/ds/Spinner";
import {
  createReleaseFlow, createRunner, fmtStarted, normalizeError, runUsageText, requeueArgv, taskActionsFor, taskLogArgv, taskShowArgv, unblockArgv,
  type ActionError, type ItemRef, type PlanShow, type TaskLog, type TaskShow,
} from "@/actions";
import { AutoApprove } from "./AutoApprove";
import { recentStatus } from "./Overview";
import type { DrawerSnapshot } from "./overviewLayout";
import { ApprovalDialog, CancelTask, ErrorLine, ItemActions, PlanDetails, QuickAction, hasItemActions, useStore, type ActionsCtx } from "./NeedsYouActions";

/** Release: step 1, then (on APPROVAL_REQUIRED) the approval modal, then release again. */
function ReleaseTask({ ctx, taskId }: { ctx: ActionsCtx; taskId: string }) {
  const f = useMemo(() => createReleaseFlow(ctx.call, ctx.factory, taskId, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone, taskId]);
  const s = useStore(f.store);
  const item = s.status === "approval" ? s.item : null;
  // After Approve succeeds the dialog's onDone runs release again, which executes the merge.
  const approvalCtx = useMemo(() => ({ ...ctx, onDone: () => f.finish() }), [ctx, f]);
  return (
    <>
      <Button size="sm" variant="primary" loading={s.status === "pending"} onClick={() => void f.start()}>Release</Button>
      {s.status === "error" && <ErrorLine error={s.error} />}
      {item && <ApprovalDialog ctx={approvalCtx} item={item} onClose={f.dismiss} />}
    </>
  );
}

/** Only the actions the CLI accepts in this task state (see `taskActionsFor`). */
export function TaskActions({ ctx, taskId, status }: { ctx: ActionsCtx; taskId: string; status: string }) {
  const actions = taskActionsFor(status);
  return (
    <>
      {actions.includes("requeue") && <QuickAction ctx={ctx} label="Requeue" argv={requeueArgv(taskId)} />}
      {actions.includes("unblock") && <QuickAction ctx={ctx} label="Unblock" argv={unblockArgv({ id: taskId, kind: "task", title: taskId })} />}
      {actions.includes("release") && <ReleaseTask ctx={ctx} taskId={taskId} />}
      {actions.includes("cancel") && <CancelTask ctx={ctx} taskId={taskId} status={status} />}
    </>
  );
}

/** "cached: N gates" badge on a run row; the disclosure lists each gate and the run that answered it. */
export function CachedGates({ runId, cached, defaultOpen = false }: { runId: string; cached?: Record<string, string> | null; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const entries = Object.entries(cached ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return null;
  const listId = `cached-gates-${runId}`;
  return (
    <>
      {" "}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((o) => !o)}
        className="cursor-pointer border-0 bg-transparent p-0 align-middle"
      >
        <Badge>{`cached: ${entries.length} ${entries.length === 1 ? "gate" : "gates"}`}</Badge>
      </button>
      {open && (
        <ul id={listId} aria-label={`Cached gates for ${runId}`} className="m-0 mt-1 flex flex-col gap-0.5 pl-4 text-caption text-ink-2">
          {entries.map(([gate, source]) => <li key={gate} className="list-none">{`${gate} · from run ${source}`}</li>)}
        </ul>
      )}
    </>
  );
}

export type Load<T> = { status: "loading" } | { status: "error"; error: ActionError } | { status: "ready"; data: T };

/** Read-only task detail: status, runs and the selected run's worker log. */
export function TaskDetailView({ taskId, show, log, onSelectRun, selectedRun }: {
  taskId: string;
  show: Load<TaskShow>;
  log: Load<TaskLog>;
  selectedRun?: string;
  onSelectRun?: (runId: string) => void;
}) {
  if (show.status === "loading") return <p role="status" className="m-0 flex items-center gap-2 text-body text-ink-2"><Spinner size="sm" decorative />Loading task</p>;
  if (show.status === "error") return <ErrorLine error={show.error} />;
  const t = show.data;
  const st = recentStatus(t.status);
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-label text-ink-2">{`${taskId} · ${st.label} · attempt ${t.attempt}`}</p>
      {t.last_error && <p className="m-0 text-label text-bad-ink">{`Last error: ${t.last_error}`}</p>}
      <section aria-label="Runs" className="flex flex-col gap-2">
        <h3 className="m-0 text-label font-semibold text-ink">Runs</h3>
        {t.runs.length === 0 ? (
          <p className="m-0 text-label text-ink-2">No runs yet.</p>
        ) : (
          <ul className="m-0 flex flex-col gap-1 p-0">
            {t.runs.map((r) => (
              <li key={r.run_id} className="list-none text-label text-ink">
                <button
                  type="button"
                  aria-pressed={selectedRun === r.run_id}
                  onClick={() => onSelectRun?.(r.run_id)}
                  className="cursor-pointer border-0 bg-transparent p-0 text-left text-label text-ink underline-offset-2 hover:underline"
                >
                  {`${r.run_id} · ${fmtStarted(r.started_at)} · ${r.outcome} · ${runUsageText(r)}`}
                </button>
                <CachedGates runId={r.run_id} cached={r.gate_cached} />
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-label="Worker log" className="flex flex-col gap-2">
        <h3 className="m-0 text-label font-semibold text-ink">Worker log</h3>
        {t.runs.length === 0 ? (
          <p className="m-0 text-label text-ink-2">No log yet. The task has not run.</p>
        ) : log.status === "loading" ? (
          <p role="status" className="m-0 flex items-center gap-2 text-label text-ink-2"><Spinner size="sm" decorative />Loading log</p>
        ) : log.status === "error" ? (
          <ErrorLine error={log.error} />
        ) : log.data.worker_log === "" ? (
          <p className="m-0 text-label text-ink-2">This run wrote no log output.</p>
        ) : (
          <>
            {log.data.truncated && <p className="m-0 text-caption text-ink-2">Showing the last 256 KB of this log.</p>}
            <pre tabIndex={0} aria-label="Worker log output" className="m-0 max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-panel p-3 text-caption text-ink">{log.data.worker_log}</pre>
          </>
        )}
      </section>
    </div>
  );
}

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
  const [run, setRun] = useState<string | undefined>();
  const show = useQuery({ queryKey: ["task-show", ctx.factory, taskId, status], queryFn: () => ctx.call("run_action", { id: ctx.factory, argv: taskShowArgv(taskId) }) as Promise<TaskShow> });
  const runId = run ?? show.data?.runs.at(-1)?.run_id;
  useEffect(() => { setRun(undefined); }, [taskId]);
  const hasRuns = (show.data?.runs.length ?? 0) > 0;
  const log = useQuery({
    queryKey: ["task-log", ctx.factory, taskId, runId],
    enabled: hasRuns,
    queryFn: () => ctx.call("run_action", { id: ctx.factory, argv: taskLogArgv(taskId, runId) }) as Promise<TaskLog>,
  });
  const liveStatus = show.data?.status ?? status;
  const hasActions = taskActionsFor(liveStatus).length > 0;
  return (
    <SlideOver title={`Task ${taskId}`} onClose={onClose} footer={hasActions ? <div className="flex flex-wrap items-center justify-end gap-2"><TaskActions ctx={ctx} taskId={taskId} status={liveStatus} /></div> : undefined}>
      {snapshot && <SnapshotSummary snap={snapshot} />}
      <TaskDetailView taskId={taskId} show={toLoad(show)} log={toLoad(log)} selectedRun={runId} onSelectRun={setRun} />
      {show.data && <AutoApprove ctx={ctx} taskId={taskId} current={show.data.auto_approve} onChanged={() => show.refetch()} />}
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

/** `plan:<id>` and bare plan ids both resolve to the plan id `plan show` takes. */
export const planIdOf = (id: string) => (id.startsWith("plan:") ? id.slice(5) : id);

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
  const show = useQuery({ queryKey: ["plan-show", ctx.factory, pid], queryFn: () => ctx.call("run_action", { id: ctx.factory, argv: ["plan", "show", pid] }) as Promise<PlanShow> });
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
