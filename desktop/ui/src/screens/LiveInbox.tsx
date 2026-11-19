import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  approveArgv, cancelArgv, createRunner, loadBinding, loadPendingTaskId, loadControls, normalizeError, rejectArgv, taskShowArgv, unblockArgv,
  type ActionError, type Binding, type Call, type FactoryControls, type TaskShow,
} from "@/actions";
import { AppShell, type ShellControls, type ShellFactory, type ShellView } from "@/components/shell/AppShell";
import { factoryName, isUsable, listOverviewOptions, type FactoryRow } from "@/factories";
import { autonomyLabel, daemonState, decisionKind, decisions, isTypingTarget, keepDecision, needsYouCount, nextDecision, readLastVisit, writeLastVisit } from "@/inbox";
import { FailureStreak, POLL_MS, type Overview, type OverviewItem } from "@/overview";
import { activityHash, boardHashFor, healthHash, inboxHash, routinesHash } from "@/routes";
import { ApprovalDialog, ConfirmDialog, useStore, type ActionsCtx } from "./NeedsYouActions";
import { toLoad } from "./TaskActions";
import type { DecisionActions, DecisionDetails } from "./DecisionPane";

/** Sidebar daemon/killswitch from `loadControls`; unknown until it answers or when it fails. */
export function toShellControls(c: FactoryControls | undefined): ShellControls {
  if (!c) return { daemon: "unknown", killswitch: null };
  return { daemon: c.daemon.installed ? (c.daemon.running ? "running" : "stopped") : "not_installed", killswitch: c.killswitch };
}

/** Sidebar/banner controls: payload daemon + autonomy win over `loadControls` when present (older efk falls back). */
export function mergeControls(ov: Overview | undefined, controls: ShellControls): ShellControls {
  return { ...controls, daemon: daemonState(ov, controls.daemon), autonomy: autonomyLabel(ov) };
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
    { id: "pipeline", label: "Pipeline", href: boardHashFor(id, "queued") },
    { id: "routines", label: "Routines", href: routinesHash(id) },
    { id: "activity", label: "Activity", href: activityHash(id) },
    { id: "health", label: "Health", href: healthHash(id) },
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
  const task = useQuery({
    queryKey: ["task-show", ctx.factory, item?.id ?? ""],
    queryFn: () => ctx.call("run_action", { id: ctx.factory, argv: taskShowArgv(item!.id) }) as Promise<TaskShow>,
    enabled: k === "task",
    retry: 0,
  });
  const pendingTask = useQuery({
    queryKey: ["pending-task", ctx.factory, item?.id ?? ""],
    queryFn: () => loadPendingTaskId(ctx.call, ctx.factory, item!.id),
    enabled: k === "effect",
    retry: 0,
  });
  const b: Binding = binding.data ?? (binding.error ? { status: "error", error: normalizeError(binding.error) } : { status: "loading" });
  const details: DecisionDetails = wantsBinding ? { kind: k === "config" ? "config" : "plan", binding: b } : k === "task" ? { kind: "task", load: toLoad(task) } : k === "effect" ? { kind: "effect", taskId: toLoad(pendingTask) } : { kind: "item" };
  const reload = () => void (wantsBinding ? binding.refetch() : task.refetch());
  return { details, reload };
}

/** Wires the pane's buttons to the existing argv helpers and dialogs. */
function useDecisionActions(ctx: ActionsCtx, item: OverviewItem | null, details: DecisionDetails, reload: () => void) {
  const runner = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const run = useStore(runner.store);
  const [dialog, setDialog] = useState<"approve" | "cancel" | null>(null);
  const cancelRunner = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const cancelState = useStore(cancelRunner.store);
  useEffect(() => { runner.reset(); setDialog(null); }, [item?.id, runner]);
  useEffect(() => { if (cancelState.status === "success") setDialog(null); }, [cancelState.status]);
  const actions: DecisionActions = { busy: run.status === "pending", error: run.status === "error" ? (run.error as ActionError) : null, onReload: reload };
  if (item) {
    const ref = { id: item.id, kind: item.kind, title: item.title };
    const k = decisionKind(item);
    const b = details.kind === "plan" || details.kind === "config" ? details.binding : null;
    if ((k === "plan" || k === "config") && b?.status === "ready") actions.onPrimary = () => void runner.run(approveArgv(ref, b.token));
    if (k === "plan" || k === "plan-blocked") actions.onSecondary = () => void runner.run(rejectArgv(ref));
    if (k === "task") {
      actions.onPrimary = () => void runner.run(unblockArgv(ref));
      actions.onSecondary = () => { cancelRunner.reset(); setDialog("cancel"); };
    }
    if (k === "effect" || k === "killswitch") actions.onPrimary = () => setDialog("approve");
    if (k === "improve") actions.onCopy = (text) => void navigator.clipboard?.writeText(text);
  }
  const dialogs = item && dialog === "approve" ? (
    <ApprovalDialog ctx={ctx} item={{ id: item.id, kind: item.kind, title: item.title }} onClose={() => setDialog(null)} />
  ) : item && dialog === "cancel" ? (
    <ConfirmDialog title={`Cancel ${item.id}?`} confirmLabel="Cancel task" state={cancelState} run={() => void cancelRunner.run(cancelArgv(item.id, item.status))} onClose={() => setDialog(null)} />
  ) : null;
  return { actions, dialogs };
}

/** Selection (AC-8), j/k + Enter (AC-16), and last visit (AC-14) for one factory's inbox. */
export function useInboxState(factory: string, data: Overview | undefined) {
  const [selected, setSelected] = useState<string | null>(null);
  const items = useMemo(() => (data ? decisions(data) : []), [data]);
  const sel = keepDecision(items, selected);
  const [lastVisit] = useState(() => readLastVisit(factory, window.localStorage));
  const latest = useRef<string | null>(null);
  latest.current = data?.generated_at ?? latest.current;
  useEffect(() => () => { if (latest.current) writeLastVisit(factory, latest.current, window.localStorage); }, [factory]);
  const selRef = useRef(sel);
  selRef.current = sel;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(document.activeElement as HTMLElement | null) || document.querySelector("dialog[open]")) return;
      if (e.key === "j" || e.key === "k") {
        const id = nextDecision(itemsRef.current, selRef.current, e.key);
        if (id === null) return;
        e.preventDefault();
        setSelected(id);
        document.getElementById(`decision-${id}`)?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && !(document.activeElement instanceof HTMLButtonElement || document.activeElement instanceof HTMLAnchorElement)) {
        const b = document.querySelector<HTMLElement>("[data-primary-action]");
        if (b) { e.preventDefault(); b.focus(); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const select = useCallback((id: string) => setSelected(id), []);
  return { selected: sel, select, lastVisit, item: items.find((i) => i.id === sel) ?? null };
}

export { useDecisionActions, useDecisionDetails };
