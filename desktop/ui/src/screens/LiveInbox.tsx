import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  approveArgv, cancelArgv, createAutonomousApproval, improveCommand, createReleaseFlow, createRunner, createStore, planIdOf, releaseTaskIdOf, type ReleaseState, loadBinding, loadPendingTaskId, loadControls, normalizeError, rejectArgv, unblockArgv,
  type ActionError, type Binding, type Call, type FactoryControls,
} from "@/actions";
import { AppShell, type ShellControls, type ShellFactory, type ShellView } from "@/components/shell/AppShell";
import { factoryName, isUsable, listOverviewOptions, type FactoryRow } from "@/factories";
import { autonomyLabel, daemonState, decisionKind, decisions, isRevising, detailsTarget, inboxKey, isTypingTarget, keepDecision, needsYouCount, panelAfterRefetch, allClearOnPayload, readAllClearDismissed, writeAllClearDismissed, readLastVisit, slideBack, slidePush, writeLastVisit, type RowAction, type SlideEntry } from "@/inbox";
import { FailureStreak, POLL_MS, type Overview, type OverviewItem } from "@/overview";
import { activityHash, boardHashFor, healthHash, inboxHash, routinesHash, settingsHash } from "@/routes";
import { ApprovalDialog, AutonomousApproveDialog, ConfirmDialog, ReviseDialog, useStore, type ActionsCtx } from "./NeedsYouActions";
import { toLoad } from "./TaskActions";
import type { DecisionActions, DecisionDetails } from "./DecisionPane";
import { useTaskLive } from "./task/useTaskLive";

/** Sidebar daemon/killswitch from `loadControls`; unknown until it answers or when it fails. */
export function toShellControls(c: FactoryControls | undefined): ShellControls {
  if (!c) return { daemon: "unknown", killswitch: null };
  return { daemon: c.daemon.installed ? (c.daemon.running ? "running" : "stopped") : "not_installed", killswitch: c.killswitch };
}

/**
 * Sidebar/banner controls: payload daemon + autonomy win over `loadControls` when present (older efk falls back).
 * Resources come only from the payload (absent from older efk and on Windows: the group hides).
 */
export function mergeControls(ov: Overview | undefined, controls: ShellControls): ShellControls {
  return { ...controls, daemon: daemonState(ov, controls.daemon), autonomy: autonomyLabel(ov), resources: ov?.daemon?.resources };
}

/** Browser preview controls per state (R6). */
export function previewControls(state: string): ShellControls {
  switch (state) {
    case "empty": return { daemon: "not_installed", killswitch: false };
    case "error": return { daemon: "unknown", killswitch: null };
    case "killswitch": return { daemon: "running", killswitch: true };
    case "daemon": return { daemon: "stopped", killswitch: false };
    default: return { daemon: "running", killswitch: false };
  }
}

/** Sidebar views, Inbox count from the payload (I-1). */
export function shellViews(id: string, data?: Overview): ShellView[] {
  return [
    { id: "inbox", label: "Inbox", href: inboxHash(id), count: data ? needsYouCount(data) : undefined },
    { id: "pipeline", label: "Pipeline", href: boardHashFor(id, []) },
    { id: "routines", label: "Routines", href: routinesHash(id) },
    { id: "activity", label: "Activity", href: activityHash(id) },
    { id: "health", label: "Health", href: healthHash(id) },
    { id: "settings", label: "Settings", href: settingsHash(id) },
  ];
}

/** Sidebar factories: one shared list-overview query per usable row; count null while loading. */
export function useShellFactories(rows: FactoryRow[], call?: Call): ShellFactory[] {
  const streaks = useRef(new Map<string, FailureStreak>());
  const streak = (id: string) => {
    let s = streaks.current.get(id);
    if (!s) streaks.current.set(id, (s = new FailureStreak()));
    return s;
  };
  const usable = rows.filter(isUsable);
  const qs = useQueries({ queries: usable.map((r) => listOverviewOptions(r.id, streak(r.id), call)) });
  const byId = new Map(usable.map((r, i) => [r.id, qs[i]]));
  return rows.map((r) => {
    const d = byId.get(r.id)?.data;
    return { id: r.id, name: factoryName(r), needsYou: d ? needsYouCount(d) : null, href: inboxHash(r.id), disabled: !isUsable(r) };
  });
}

export function useShellControls(ctx: ActionsCtx): { controls: ShellControls; refetch: () => Promise<unknown> } {
  const q = useQuery({ queryKey: ["controls", ctx.factory], queryFn: () => loadControls(ctx.call, ctx.factory), refetchInterval: POLL_MS });
  return { controls: toShellControls(q.error ? undefined : q.data), refetch: q.refetch };
}

/** Loads what the selected decision's pane shows (binding for plan/config, task show for tasks). */
function useDecisionDetails(ctx: ActionsCtx, item: OverviewItem | null): { details: DecisionDetails; reload: () => void } {
  const k = item ? decisionKind(item) : null;
  const wantsBinding = k === "plan" || k === "plan-blocked" || k === "config";
  const binding = useQuery({
    queryKey: ["binding", ctx.factory, item?.id ?? ""],
    queryFn: () => loadBinding(ctx.call, ctx.factory, { id: item!.id, kind: item!.kind, title: item!.title }),
    enabled: wantsBinding,
    retry: 0,
  });
  const isTask = k === "task" || k === "release" || (k === "plan-stuck" && !!item?.task_id);
  const taskId = k === "plan-stuck" ? item?.task_id ?? "" : k === "release" && item ? releaseTaskIdOf(item.id) : item?.id ?? "";
  const task = useTaskLive(ctx, taskId, { enabled: isTask });
  const pendingTask = useQuery({
    queryKey: ["pending-task", ctx.factory, item?.id ?? ""],
    queryFn: () => loadPendingTaskId(ctx.call, ctx.factory, item!.id),
    enabled: k === "effect",
    retry: 0,
  });
  const b: Binding = binding.data ?? (binding.error ? { status: "error", error: normalizeError(binding.error) } : { status: "loading" });
  const details: DecisionDetails = wantsBinding ? { kind: k === "config" ? "config" : "plan", binding: b } : isTask ? { kind: "task", live: task } : k === "effect" ? { kind: "effect", taskId: toLoad(pendingTask) } : { kind: "item" };
  const reload = () => void (wantsBinding ? binding.refetch() : task.reload());
  return { details, reload };
}

const IDLE_RELEASE = createStore<ReleaseState>({ status: "idle" });

/** One release at a time: `release <task>`, and on APPROVAL_REQUIRED the approval dialog, then release again. No optimistic removal: the next overview refetch drops the row. */
export function useReleaseAction(ctx: ActionsCtx) {
  const [cur, setCur] = useState<{ flow: ReturnType<typeof createReleaseFlow>; taskId: string } | null>(null);
  const s = useStore(cur?.flow.store ?? IDLE_RELEASE);
  const start = useCallback((taskId: string) => {
    const flow = createReleaseFlow(ctx.call, ctx.factory, taskId, ctx.onDone);
    setCur({ flow, taskId });
    void flow.start();
  }, [ctx.call, ctx.factory, ctx.onDone]);
  const approval = cur && s.status === "approval" ? (
    <ApprovalDialog ctx={{ ...ctx, onDone: () => cur.flow.finish() }} item={s.item} onClose={cur.flow.dismiss} />
  ) : null;
  return {
    start,
    taskId: cur?.taskId ?? null,
    busy: s.status === "pending",
    error: s.status === "error" ? s.error : null,
    approval,
  };
}

/** The task a Cancel acts on: a plan-stuck decision cancels its blocked review task. */
export const cancelTarget = (it: OverviewItem): { id: string; status: string } =>
  it.kind === "plan-stuck" && it.task_id ? { id: it.task_id, status: "blocked" } : { id: it.id, status: it.status };

/** Wires the pane's buttons to the existing argv helpers and dialogs. */
function useDecisionActions(ctx: ActionsCtx, item: OverviewItem | null, details: DecisionDetails, reload: () => void) {
  const runner = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const run = useStore(runner.store);
  const [dialog, setDialog] = useState<"approve" | "cancel" | "revise" | null>(null);
  const cancelRunner = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const cancelState = useStore(cancelRunner.store);
  useEffect(() => { runner.reset(); setDialog(null); }, [item?.id, runner]);
  useEffect(() => { if (cancelState.status === "success") setDialog(null); }, [cancelState.status]);
  const rel = useReleaseAction(ctx);
  // "Approve and run autonomously…": one flow per open plan decision (preview → confirm dialog → approve).
  const autoPlan = item && decisionKind(item) === "plan" ? planIdOf(item.id) : "";
  const auto = useMemo(() => createAutonomousApproval(ctx.call, ctx.factory, autoPlan, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone, autoPlan]);
  const autoState = useStore(auto.store);
  const relHere = rel.taskId === (item ? releaseTaskIdOf(item.id) : null);
  const actions: DecisionActions = {
    busy: run.status === "pending" || (rel.busy && relHere) || autoState.status === "previewing" || autoState.status === "pending",
    error: run.status === "error" ? (run.error as ActionError) : autoState.status === "error" ? autoState.error : rel.error && relHere ? rel.error : null,
    onReload: () => { auto.reset(); reload(); },
    autoBusy: autoState.status === "previewing" || autoState.status === "pending",
  };
  if (item) {
    const ref = { id: item.id, kind: item.kind, title: item.title, task_id: item.task_id };
    const k = decisionKind(item);
    const b = details.kind === "plan" || details.kind === "config" ? details.binding : null;
    if ((k === "plan" || k === "config") && b?.status === "ready") actions.onPrimary = () => void runner.run(approveArgv(ref, b.token));
    if (k === "plan" && b?.status === "ready") actions.onAutonomous = () => void auto.start(b.token);
    if (k === "plan-blocked" && !isRevising(item)) actions.onRevise = () => setDialog("revise");
    if (k === "plan" || k === "plan-blocked") actions.onSecondary = () => void runner.run(rejectArgv(ref));
    if (k === "plan-stuck" && item.task_id) {
      actions.onPrimary = () => void runner.run(unblockArgv(ref));
      actions.onSecondary = () => { cancelRunner.reset(); setDialog("cancel"); };
    }
    if (k === "task") {
      actions.onPrimary = () => void runner.run(unblockArgv(ref));
      actions.onSecondary = () => { cancelRunner.reset(); setDialog("cancel"); };
    }
    if (k === "release") actions.onPrimary = () => rel.start(releaseTaskIdOf(item.id));
    if (k === "effect" || k === "killswitch") actions.onPrimary = () => setDialog("approve");
    if (k === "improve") actions.onCopy = (text) => void navigator.clipboard?.writeText(text);
  }
  const autoDialog = item && (autoState.status === "confirm" || autoState.status === "pending") ? (
    <AutonomousApproveDialog title={item.title || planIdOf(item.id)} what={autoState.what} pending={autoState.status === "pending"} onConfirm={() => void auto.confirm()} onClose={auto.dismiss} />
  ) : null;
  const dialogs = rel.approval ?? autoDialog ?? (item && dialog === "approve" ? (
    <ApprovalDialog ctx={ctx} item={{ id: item.id, kind: item.kind, title: item.title }} onClose={() => setDialog(null)} />
  ) : item && dialog === "revise" ? (
    <ReviseDialog ctx={ctx} item={{ id: item.id, kind: item.kind, title: item.title }} onClose={() => setDialog(null)} />
  ) : item && dialog === "cancel" ? (
    <ConfirmDialog title={`Cancel ${cancelTarget(item).id}?`} tone="destructive" confirmLabel="Cancel task" state={cancelState} run={() => void cancelRunner.run(cancelArgv(cancelTarget(item).id, cancelTarget(item).status))} onClose={() => setDialog(null)} />
  ) : null);
  return { actions, dialogs };
}

/** Highlight (j/k), open panel stack (click / Enter / chip), and last visit (AC-14) for one factory's inbox. */
export function useInboxState(factory: string, data: Overview | undefined, active = true) {
  const [selected, setSelected] = useState<string | null>(null);
  const [rawStack, setStack] = useState<SlideEntry[]>([]);
  const items = useMemo(() => (data ? decisions(data) : []), [data]);
  const sel = keepDecision(items, selected);
  const stack = data ? panelAfterRefetch(items, rawStack) : rawStack;
  useEffect(() => { if (stack !== rawStack) setStack(stack); }, [stack, rawStack]);
  const [lastVisit] = useState(() => readLastVisit(factory, window.localStorage));
  const latest = useRef<string | null>(null);
  latest.current = data?.generated_at ?? latest.current;
  useEffect(() => () => { if (latest.current) writeLastVisit(factory, latest.current, window.localStorage); }, [factory]);
  const [allClearDismissed, setAllClearDismissed] = useState(() => readAllClearDismissed(factory, window.localStorage));
  const hasDecisions = !!data && items.length > 0;
  useEffect(() => { setAllClearDismissed((d) => allClearOnPayload(d, hasDecisions, factory, window.localStorage)); }, [hasDecisions, factory]);
  const dismissAllClear = useCallback(() => {
    writeAllClearDismissed(factory, window.localStorage);
    setAllClearDismissed(true);
    document.getElementById("inbox-heading")?.focus();
  }, [factory]);
  const selRef = useRef(sel);
  selRef.current = sel;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!activeRef.current || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = document.activeElement;
      // Enter on a focused button/link is that control's own click, not "open the highlight".
      if (e.key === "Enter" && (el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement)) return;
      const r = inboxKey({ items: itemsRef.current, selected: selRef.current, open: null, typing: isTypingTarget(el as HTMLElement | null), dialogOpen: !!document.querySelector("dialog[open]") }, e.key);
      if (!r.preventDefault) return;
      e.preventDefault();
      setSelected(r.selected);
      if (r.open) {
        // Focus the row so the panel returns focus to it on close (AC-5/AC-9).
        document.getElementById(`decision-${r.open}`)?.focus();
        setStack([{ type: "decision", id: r.open }]);
      } else if (r.selected) document.getElementById(`decision-${r.selected}`)?.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const select = useCallback((id: string) => setSelected(id), []);
  const openItem = useCallback((id: string) => { setSelected(id); setStack([{ type: "decision", id }]); }, []);
  const openPlan = useCallback((id: string) => setStack((s) => slidePush(s, { type: "plan", id })), []);
  const openTask = useCallback((id: string) => setStack((s) => slidePush(s, { type: "task", id })), []);
  const back = useCallback(() => setStack((s) => slideBack(s)), []);
  const close = useCallback(() => setStack([]), []);
  const root = stack[0];
  return {
    selected: sel, select, lastVisit, allClearDismissed, dismissAllClear, stack, openItem, openPlan, openTask, back, close,
    open: root?.type === "decision" ? root.id : null,
    /** The decision whose evidence loads: the open one (top of the stack), never the highlight (AC-8). */
    item: detailsTarget(items, stack),
  };
}

/** Inline row actions: Unblock / Retry / Release run at once; Cancel, Reject and Turn off confirm first; Approve / Apply open the approval modal (binding shown); Revise its note dialog; Copy copies. */
export function useRowActions(ctx: ActionsCtx) {
  const runner = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const run = useStore(runner.store);
  const cancelRunner = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const cancelState = useStore(cancelRunner.store);
  const rejectRunner = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const rejectState = useStore(rejectRunner.store);
  const rel = useReleaseAction(ctx);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: "cancel" | "killswitch" | "approve" | "reject" | "revise"; item: OverviewItem } | null>(null);
  useEffect(() => { if (cancelState.status === "success" || rejectState.status === "success") setDialog(null); }, [cancelState.status, rejectState.status]);
  useEffect(() => { if (run.status !== "pending") setBusy(null); }, [run.status]);
  const onRowAction = useCallback((item: OverviewItem, act: RowAction["act"]) => {
    if (act === "unblock") {
      if (item.kind === "plan-stuck" && !item.task_id) return;
      setBusy(item.id); void runner.run(unblockArgv({ id: item.id, kind: item.kind, title: item.title, task_id: item.task_id }));
    }
    else if (act === "cancel") { cancelRunner.reset(); setDialog({ kind: "cancel", item }); }
    else if (act === "reject") { rejectRunner.reset(); setDialog({ kind: "reject", item }); }
    else if (act === "killswitch" || act === "approve" || act === "revise") setDialog({ kind: act, item });
    else if (act === "release") rel.start(releaseTaskIdOf(item.id));
    else if (act === "copy") void navigator.clipboard?.writeText(improveCommand(item));
  }, [runner, cancelRunner, rejectRunner, rel.start]);
  const ref = dialog && { id: dialog.item.id, kind: dialog.item.kind, title: dialog.item.title };
  const close = () => setDialog(null);
  const dialogs = dialog?.kind === "cancel" ? (
    <ConfirmDialog title={`Cancel ${dialog.item.id}?`} tone="destructive" confirmLabel="Cancel" state={cancelState} run={() => void cancelRunner.run(cancelArgv(dialog.item.id, dialog.item.status))} onClose={close} />
  ) : dialog?.kind === "reject" && ref ? (
    <ConfirmDialog title={`Reject plan ${planIdOf(dialog.item.id)}?`} tone="destructive" confirmLabel="Reject" state={rejectState} run={() => void rejectRunner.run(rejectArgv(ref))} onClose={close} />
  ) : (dialog?.kind === "killswitch" || dialog?.kind === "approve") && ref ? (
    <ApprovalDialog ctx={ctx} item={ref} onClose={close} />
  ) : dialog?.kind === "revise" && ref ? (
    <ReviseDialog ctx={ctx} item={ref} onClose={close} />
  ) : rel.approval;
  const busyRow = run.status === "pending" ? busy : rel.busy && rel.taskId ? `release:${rel.taskId}` : null;
  const error = run.status === "error" ? (run.error as ActionError) : rel.error;
  return { onRowAction, busyRow, error, dialogs };
}

export { useDecisionActions, useDecisionDetails };
