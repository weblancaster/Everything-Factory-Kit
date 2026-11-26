import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useQueries, useQuery } from "@tanstack/react-query";
import { FailureStreak, useOverview, type OverviewError, type OverviewItem, type StageId } from "@/overview";
import { createRunner, daemonInstallArgv } from "@/actions";
import { AppShell, ShellActionsContext, type ShellActions, type ShellControls, type ShellFactory } from "@/components/shell/AppShell";
import { isTypingTarget, needsYouCount, newRequestKey, type RowAction } from "@/inbox";
import { inTauri } from "@/runtime";
import { factoriesQueryOptions, factoryName, isUsable, listOverviewOptions, toRowModel, type FactoryRow } from "@/factories";
import { activityHash, boardHashFor, inboxHash, overviewHash, parseRoute, readLastFactory, resolveRoute, writeLastFactory, detailHash, type DetailTarget, type Resolved } from "@/routes";
import { ActivityView } from "./Activity";
import type { DecisionActions, DecisionDetails } from "./DecisionPane";
import { HealthView } from "./Health";
import { InboxView } from "./Inbox";
import { InboxPanel } from "./InboxPanel";
import { staticTaskLive, useTaskLive, type TaskLive } from "./task/useTaskLive";
import { previewTaskLive } from "./task/task.fixtures";
import { TaskDrawerView } from "./TaskActions";
import type { ActionError, PlanShow, TaskShow } from "@/actions";
import { mergeControls, previewControls, shellViews, useDecisionActions, useDecisionDetails, useInboxState, useRowActions, useShellControls, useShellFactories } from "./LiveInbox";
import { usePlanLive, type PlanLive } from "./plan/usePlanLive";
import { PREVIEW_PLAN_STATES, previewPlanLive, previewPlannerLive } from "./plan/plan.fixtures";
import { ApprovalDialog, AutonomousApproveDialog, type ActionsCtx } from "./NeedsYouActions";
import { BoardView } from "./Board";
import { LiveDetail } from "./detail/LiveDetail";
import { useReturnFocus } from "./detail/returnFocus";
import { pendingDecisionFor, rowDomId, type SeqEntry } from "@/detailNav";
import { postAskFlags, useAwaitingPostAsk } from "@/postAsk";
import { FactoriesView } from "./Factories";
import { NewFactorySheet } from "./NewFactorySheet";
import { AboutDialog, aboutHandler } from "./About";
import { LiveRoutines, RoutinesView } from "./Routines";
import { ConfigView, LiveConfig } from "./Config";
import { previewConfig } from "./config.fixtures";
import { NewRequestComposer, NewRequestView, type NewRequestPhase } from "./NewRequest";
import { draftStore, hasDraft } from "@/draft";
import type { Overview } from "@/overview";
import { CLEAR, EMPTY, FULL, LEGACY, PARTIAL, PREVIEW_PENDING_TASK, PREVIEW_PLAN_SHOW, PREVIEW_TASK_SHOW, resourcesFixture } from "./overview.fixtures";
import { previewInvoke, previewRows } from "./factories.fixtures";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type FactoryRoute = Exclude<Resolved, { kind: "factories" }>;

const go = (hash: string) => { window.location.hash = hash; };

/** First usable factory from the registry. */
export function pickFactory(rows: FactoryRow[]): FactoryRow | null {
  return rows.find(isUsable) ?? null;
}

/** Browser preview: `#inbox?state=revise|reviseinbox|revising|full|clear|dunknown|legacy|empty|partial|loading|stale|error|notfactory|killswitch|daemon`; task view: `taskqueued|taskbuilding|taskverifying|taskfailed|taskretry|taskpassed|taskreleased`; plan view: `planreviewing|planwaiting|planrunning`. */
export function previewProps(state: string) {
  switch (state) {
    case "clear": return { data: CLEAR };
    case "dunknown": return { data: { ...CLEAR, daemon: { ...CLEAR.daemon, running: null } } };
    case "legacy": return { data: LEGACY };
    case "empty": return { data: EMPTY };
    case "partial": return { data: PARTIAL };
    case "loading": return { loading: true };
    case "stale": return { data: FULL, stale: true, staleMinutes: 3 };
    case "error": return { error: { code: "NOT_INSTALLED", message: "efk not found" } };
    case "notfactory": return { error: { code: "NOT_A_FACTORY", message: "not a factory", remediation: "Run `efk interview start` in this folder, then `efk init`." } };
    case "slideclosed": case "slidetask": case "slidedecision": case "slideplan": return { data: FULL };
    case "nrempty": return { data: EMPTY };
    case "revise": case "reviseinbox": case "revising": return { data: reviseFixture(state) };
    case "stuck": case "stuckpanel": return { data: stuckFixture() };
    case "resmeasuring": case "resstale": case "resstopped": case "resnone": return { data: resourcesFixture(state) };
    default: return { data: FULL };
  }
}

/** Preview payload for the browser board (`#board?stage=<id>&state=<name>`). */
export function previewData(state: string): Overview | undefined {
  const p = previewProps(state);
  return "data" in p ? p.data : undefined;
}

type InboxRowAction = (item: OverviewItem, act: RowAction["act"]) => void;
type ShellKind = "inbox" | "activity" | "health" | "pipeline" | "routines" | "settings";

/** Centre + aside for one factory view; shared by the live screen and the browser preview. */
function FactoryBody({ kind, factoryId, factoryName: name, data, error, loading, stale, staleMinutes, controls, inbox, details, actions, planLive, taskLive, rows, onRetry, onDaemon, onTurnOffKillswitch, onNewRequest, hasDraft: draft, call }: {
  call?: Invoke;
  onNewRequest?: () => void;
  hasDraft?: boolean;
  kind: Exclude<ShellKind, "pipeline" | "routines" | "settings">;
  factoryId: string;
  factoryName: string;
  data?: Overview;
  error?: OverviewError | null;
  loading?: boolean;
  stale?: boolean;
  staleMinutes?: number;
  controls: ShellControls;
  inbox: ReturnType<typeof useInboxState>;
  details: DecisionDetails;
  actions: DecisionActions;
  planLive: PlanLive;
  taskLive: TaskLive | null;
  rows?: { onRowAction?: InboxRowAction; busyRow?: string | null; error?: ActionError | null };
  onRetry?: () => void;
  onDaemon?: () => void;
  onTurnOffKillswitch?: () => void;
}) {
  const now = new Date();
  if (kind === "health") return { main: <HealthView data={data} error={error} loading={loading} stale={stale} staleMinutes={staleMinutes} onRetry={onRetry} call={call} factory={factoryId} />, overlay: null };
  if (kind === "activity") return { main: <ActivityView data={data} lastVisit={inbox.lastVisit} now={now} />, overlay: null };
  return {
    main: (
      <InboxView data={data} error={error} loading={loading} factoryId={factoryId} factoryName={name} controls={controls}
        selected={inbox.selected} onSelect={inbox.select} open={inbox.open} onOpen={inbox.openItem} onOpenPlan={inbox.openPlan}
        onRowAction={rows?.onRowAction} busyRow={rows?.busyRow} rowError={rows?.error} lastVisit={inbox.lastVisit} now={now} activityHref={activityHash(factoryId)}
        onRetry={onRetry} onDaemon={onDaemon} onTurnOffKillswitch={onTurnOffKillswitch} onNewRequest={onNewRequest} hasDraft={draft}
        allClearDismissed={inbox.allClearDismissed} onDismissAllClear={inbox.dismissAllClear} />
    ),
    overlay: data ? (
      <InboxPanel data={data} now={now} stack={inbox.stack} decision={inbox.item} details={details} actions={actions} planLive={planLive} taskLive={taskLive}
        onClose={inbox.close} onBack={inbox.back} onOpenPlan={inbox.openPlan} onOpenTask={inbox.openTask} onOpenDecision={inbox.openItem} />
    ) : null,
  };
}

function LiveFactory({ route, rows, call }: { route: FactoryRoute; rows: FactoryRow[]; call?: Invoke }) {
  const q = useOverview(route.id, call);
  useEffect(() => { writeLastFactory(route.id); }, [route.id]);
  const row = rows.find((r) => r.id === route.id);
  const refetch = q.refetch;
  const ctx = useMemo<ActionsCtx>(() => ({ call: call ?? invoke, factory: route.id, onDone: () => refetch() }), [call, route.id, refetch]);
  const factories = useShellFactories(rows, call);
  const sc = useShellControls(ctx);
  const controls = mergeControls(q.data, sc.controls);
  const inner = useMemo<ActionsCtx>(() => ({ ...ctx, onDone: async () => { await Promise.all([refetch(), sc.refetch()]); } }), [ctx, refetch, sc.refetch]);
  const awaitingPostAsk = useAwaitingPostAsk(route.id);
  // The first successful fetch after an ask consumes the flag, whatever it contains.
  useEffect(() => { if (awaitingPostAsk && q.data) postAskFlags.clear(route.id); }, [awaitingPostAsk, q.data, route.id]);
  const inbox = useInboxState(route.id, q.data, route.kind === "inbox");
  const pageDecision = route.kind === "detail" ? pendingDecisionFor(q.data, route.target) : null;
  const decisionItem = route.kind === "inbox" ? inbox.item : pageDecision;
  const { details, reload } = useDecisionDetails(inner, decisionItem);
  const { actions, dialogs } = useDecisionActions(inner, decisionItem, details, reload);
  const lastList = useRef<{ key: string; list: SeqEntry[] }>({ key: "", list: [] });
  useReturnFocus(route.kind === "board" || route.kind === "inbox", !!q.data);
  const [ks, setKs] = useState(false);
  const daemonRunner = useMemo(() => createRunner(inner.call, inner.factory, inner.onDone), [inner]);
  // No `daemon start` verb exists; `daemon install` (re)loads the agent for both stopped and not installed.
  const onDaemon = () => void daemonRunner.run(daemonInstallArgv());
  const views = shellViews(route.id, q.data);
  const top = inbox.stack[inbox.stack.length - 1];
  const planLive = usePlanLive(inner, route.kind === "inbox" && top?.type === "plan" ? top.id : "");
  const topTask = useTaskLive(inner, route.kind === "inbox" && top?.type === "task" ? top.id : "");
  const rowActions = useRowActions(inner);
  const isInbox = route.kind === "inbox";
  const [composer, setComposer] = useState(false);
  // A saved draft marks the header button; re-read whenever the sheet closes (and on factory change).
  const [draftSaved, setDraftSaved] = useState(() => hasDraft(route.id, draftStore()));
  useEffect(() => { if (!composer) setDraftSaved(hasDraft(route.id, draftStore())); }, [composer, route.id]);
  useEffect(() => { setComposer(false); }, [route.id]);
  useEffect(() => {
    if (!isInbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (!newRequestKey(e.key, { typing: isTypingTarget(document.activeElement as HTMLElement | null), dialogOpen: !!document.querySelector("dialog[open]"), mod: e.metaKey || e.ctrlKey || e.altKey })) return;
      e.preventDefault();
      setComposer(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isInbox]);
  const shell = (view: ShellKind, main: ReactNode) => (
    <AppShell factories={factories} current={route.id} views={views} view={view} controls={controls}>{main}</AppShell>
  );
  if (route.kind === "routines") return shell("routines", <LiveRoutines ctx={inner} />);
  if (route.kind === "settings") return shell("settings", <LiveConfig ctx={inner} />);
  if (route.kind === "board") {
    return shell("pipeline", <BoardView actions={inner} stages={route.stages} onStages={(next) => go(boardHashFor(route.id, next))} data={q.data} error={q.error as OverviewError | null} loading={q.isPending} awaitingPostAsk={awaitingPostAsk} onRetry={() => void q.refetch()} onOpen={(t: DetailTarget) => go(detailHash(route.id, t, { list: "board", stages: route.stages }))} />);
  }
  if (route.kind === "detail") {
    const from = route.from;
    const rowIdFor = (t: DetailTarget): string | null => {
      if (from.list === "board") return rowDomId(t);
      const d = from.list === "inbox" ? pendingDecisionFor(q.data, t) : null;
      return d ? `decision-${d.id}` : null;
    };
    return (
      <>
        {shell(from.list === "board" ? "pipeline" : "inbox",
          <LiveDetail key={`${route.target.type}:${route.target.id}`} route={route} ctx={inner} data={q.data}
            decision={pageDecision ? { item: pageDecision, details, actions } : null} lastList={lastList} rowIdFor={rowIdFor} />)}
        {dialogs}
      </>
    );
  }
  const body = FactoryBody({
    kind: route.kind, factoryId: route.id, factoryName: row ? factoryName(row) : route.id, data: q.data, error: q.error as OverviewError | null,
    loading: q.isPending, stale: q.stale, staleMinutes: Math.floor((Date.now() - q.dataUpdatedAt) / 60000), controls, inbox, details, actions, planLive, taskLive: top?.type === "task" ? topTask : null, rows: rowActions, onRetry: () => void q.refetch(), onDaemon, onTurnOffKillswitch: () => setKs(true), onNewRequest: () => setComposer(true), hasDraft: draftSaved, call: ctx.call,
  });
  return (
    <>
      {shell(route.kind, body.main)}
      {body.overlay}
      {composer && isInbox && <NewRequestComposer key={route.id} ctx={inner} daemon={controls.daemon} onClose={() => setComposer(false)} />}
      {dialogs}
      {rowActions.dialogs}
      {ks && <ApprovalDialog ctx={inner} item={KILLSWITCH_ITEM} onClose={() => setKs(false)} />}
    </>
  );
}

const KILLSWITCH_ITEM = { id: "killswitch", kind: "killswitch", title: "release the killswitch" };

/** Preview stand-in for the live pending read: fixture effect → its task (R2-2). */
function previewDetails(item: OverviewItem | null): DecisionDetails {
  if (item?.kind === "plan-stuck") return { kind: "task", live: staticTaskLive(PREVIEW_STUCK_SHOW, { "r-b2": { run_id: "r-b2", worker_log: "", result: null, truncated: false } }) };
  if (item?.kind === "task") return { kind: "task", live: staticTaskLive(PREVIEW_TASK_SHOW, { r2: { run_id: "r2", worker_log: "preview log", result: null, truncated: false } }) };
  if (item?.kind === "plan-blocked") return { kind: "plan", binding: { status: "ready", token: "preview", details: { kind: "plan", show: PREVIEW_BLOCKED_SHOW } } };
  if (item?.kind === "plan") return { kind: "plan", binding: { status: "ready", token: "preview", details: { kind: "plan", show: PREVIEW_PLAN_SHOW } } };
  const taskId = item ? PREVIEW_PENDING_TASK[item.id] : undefined;
  return taskId ? { kind: "effect", taskId: { status: "ready", data: taskId } } : { kind: "item" };
}

/** Slice C fixtures: a plan-blocked row (revise: pane open; revising: planner live) and a failed revision. */
function reviseFixture(state: string): Overview {
  const ov = structuredClone(FULL);
  const b = ov.off_path.find((x) => x.id === "needs_you")!;
  const blocked: OverviewItem = { id: "plan-blocked:billing", kind: "plan-blocked", title: "Billing export", status: state === "revising" ? "revising" : "draft", since: null, blockers: 2 };
  const failed: OverviewItem = { id: "revise-billing-r1.plan", kind: "task", title: "Revise: Billing export", status: "blocked_human", since: null };
  b.items = state === "reviseinbox" ? [failed, blocked] : [blocked];
  b.count = b.items.length;
  return ov;
}

const PREVIEW_STUCK_SHOW: TaskShow = {
  id: "billing.plan-review", status: "blocked", attempt: 2, last_error: "NO_RESULT",
  runs: [
    { run_id: "r-b1", started_at: "2026-11-17T19:40:00Z", outcome: "requeued" },
    { run_id: "r-b2", started_at: "2026-11-17T20:00:00Z", outcome: "blocked" },
  ],
};

/** Review stuck fixtures: the plan-stuck decision first in Needs you, and its planning row. */
function stuckFixture(): Overview {
  const ov = structuredClone(FULL);
  const b = ov.off_path.find((x) => x.id === "needs_you")!;
  const stuck: OverviewItem = { id: "review-stuck:billing", kind: "plan-stuck", title: "Billing export", status: "NO_RESULT", since: b.items[0]?.since ?? null, plan_id: "billing", task_id: "billing.plan-review", error_code: "NO_RESULT", log_line: "error: no credentials found for provider \"copilot\"" };
  b.items = [stuck, ...b.items];
  b.count = b.items.length;
  const pl = ov.stages.find((s) => s.id === "planning");
  if (pl) pl.items = [{ id: "billing", kind: "plan", title: "Billing export", status: "review_stuck", since: null }, ...pl.items.filter((i) => i.id !== "billing")];
  return ov;
}

const PREVIEW_BLOCKED_SHOW: PlanShow = {
  ...PREVIEW_PLAN_SHOW,
  review: { verdict: "BLOCK", blocker_count: 2 },
  blockers: [{ id: "b1", text: "No rollback step for the export job", line: 4 }, { id: "b2", text: "Nothing says who can download the file" }],
  notes: [{ id: "n1", text: "Consider a dry-run flag" }],
};

/** Panel the preview opens on load (`slidetask` / `slidedecision` / `slideplan`); `slideclosed` opens none. */
function usePreviewOpen(state: string, inbox: ReturnType<typeof useInboxState>) {
  const { openItem, openPlan } = inbox;
  useEffect(() => {
    if (state === "slidetask") openItem("self.t101");
    if (state === "slidedecision" || state === "slideauto") openItem("plan:billing");
    if (state === "revise" || state === "revising") openItem("plan-blocked:billing");
    if (state === "stuckpanel") openItem("review-stuck:billing");
    if (state === "slideplan") { openItem("self.t101"); openPlan("self"); }
    if (PREVIEW_PLAN_STATES.includes(state)) openPlan("self");
  }, [state, openItem, openPlan]);
}

/** Browser preview of one factory view with fixture data and controls (R6). */
function PreviewFactory({ kind, state, stages }: { kind: "inbox" | "activity" | "health" | "board" | "routines" | "settings"; state: string; stages: StageId[] }) {
  const rows = previewRows("many");
  const id = rows[0].id;
  const props = previewProps(state);
  const data = "data" in props ? props.data : undefined;
  const controls = mergeControls(data, previewControls(state));
  const inbox = useInboxState(`preview-${id}`, data);
  usePreviewOpen(state, inbox);
  const nr = previewNewRequest(state);
  const [sheet, setSheet] = useState(nr?.open ?? false);
  const taskLive = previewTaskLive(state);
  const factories: ShellFactory[] = rows.map((r) => ({ id: r.id, name: factoryName(r), needsYou: r.id === id && data ? needsYouCount(data) : null, href: inboxHash(r.id), disabled: !isUsable(r) }));
  const views = shellViews(id, data);
  const shell = (view: ShellKind, main: ReactNode) => <AppShell factories={factories} current={id} views={views} view={view} controls={controls}>{main}</AppShell>;
  if (kind === "settings") return shell("settings", <ConfigView factoryId={id} {...previewConfig(state)} />);
  if (kind === "routines") return shell("routines", <RoutinesView rows={[]} zone="UTC" />);
  if (kind === "board") {
    return shell("pipeline", <BoardView stages={stages} onStages={(next) => go(`#board${next.length ? `?stage=${next.join(",")}` : ""}${state ? `${next.length ? "&" : "?"}state=${state}` : ""}`)} onBack={() => go("#inbox")} data={previewData(state)} />);
  }
  const body = FactoryBody({
    kind, factoryId: id, factoryName: factoryName(rows[0]), data, onNewRequest: () => setSheet(true), hasDraft: nr?.draft ?? false, error: "error" in props ? (props.error as OverviewError) : null, loading: "loading" in props, stale: "stale" in props, staleMinutes: "staleMinutes" in props ? props.staleMinutes : undefined,
    controls, inbox, details: previewDetails(inbox.item), actions: { busy: false }, planLive: previewPlanLive(state), taskLive: previewTaskLive("taskbuilding"), onRetry: () => undefined,
  });
  return (
    <>
      {shell(kind, body.main)}
      {body.overlay}
      {state === "slideauto" && inbox.item && <AutonomousApproveDialog title="Billing rework" what="approve plan billing and run it autonomously: its tasks are queued now and agents approve their own effects up to reversible without asking you; kinds pinned to a human still wait for you" pending={false} onConfirm={() => undefined} onClose={() => go("#inbox?state=slidedecision")} />}
      {nr && sheet && <NewRequestView factoryId={id} text={nr.text} planId="" phase={nr.phase} hasPlanRole={nr.role} daemon={controls.daemon} touched onClose={() => setSheet(false)} planner={nr.phase.kind === "success" ? previewPlannerLive() : null} />}
      {taskLive && taskLive.show.status === "ready" && <TaskDrawerView ctx={{ call: async () => ({}), factory: id, onDone: () => undefined }} taskId={taskLive.show.data.id} status={taskLive.show.data.status} live={taskLive} onClose={() => go("#inbox")} />}
    </>
  );
}

const NR_TEXT = "Add a /healthz endpoint that returns 200 and the build sha.\n\nIt must not need auth. Cover it with a test.";

type NrPreview = { text: string; phase: NewRequestPhase; role: boolean; open: boolean; draft: boolean };

/**
 * Browser preview of the New request sheet: `#inbox?state=nrheader|nrempty|nrsheet|nrsending|nrerror|nrnorole|nrsuccess|nrdraft`.
 * Every state opens the sheet except `nrheader` (button only) and `nrempty` (empty Inbox CTA).
 * `nrdraft` shows the header as "Resume draft" (sheet closed).
 */
export function previewNewRequest(state: string): NrPreview | null {
  const base = { text: NR_TEXT, phase: { kind: "editing" } as NewRequestPhase, role: true, open: true, draft: false };
  switch (state) {
    case "nrheader": return { ...base, text: "", open: false };
    case "nrempty": return { ...base, text: "", open: false };
    case "nrsheet": return base;
    case "nrsending": return { ...base, phase: { kind: "sending" } };
    case "nrerror": return { ...base, phase: { kind: "error", error: { code: "PLAN_EXISTS", message: "plan ask-healthz already exists" } } };
    case "nrnorole": return { ...base, role: false };
    case "nrsuccess": return { ...base, phase: { kind: "success", planId: "add-a-healthz-endpoint" } };
    case "nrdraft": return { ...base, open: false, draft: true };
    default: return null;
  }
}

/** All factories: one overview query per usable row (shared key with the Overview screen, 15 s poll). */
function LiveFactories({ rows, notice, call, onNewFactory }: { rows: FactoryRow[]; notice: boolean; call?: Invoke; onNewFactory: () => void }) {
  const factories = useShellFactories(rows, call);
  const streaks = useRef(new Map<string, FailureStreak>());
  const streak = (id: string) => {
    let s = streaks.current.get(id);
    if (!s) streaks.current.set(id, (s = new FailureStreak()));
    return s;
  };
  const usable = rows.filter(isUsable);
  const qs = useQueries({ queries: usable.map((r) => listOverviewOptions(r.id, streak(r.id), call)) });
  const byId = new Map(usable.map((r, i) => [r.id, qs[i]]));
  const models = rows.map((r) => {
    const q = byId.get(r.id);
    return toRowModel(r, { data: q?.data, error: (q?.error as OverviewError | null) ?? null, failures: streak(r.id).count });
  });
  return (
    <AppShell factories={factories}>
      <FactoriesView rows={models} notice={notice} onNewFactory={onNewFactory} onOpen={(id) => { writeLastFactory(id); go(overviewHash(id)); }} />
    </AppShell>
  );
}

/** App shell below the gallery: registry → route → All factories / Overview / Board. */
export function OverviewScreen({ hash, previewState }: { hash: string; previewState: string }) {
  const tauri = inTauri();
  const call = useMemo<Invoke | undefined>(() => (tauri ? undefined : previewInvoke(previewState)), [tauri, previewState]);
  const reg = useQuery({ ...factoriesQueryOptions(call), queryKey: ["factories", tauri ? "" : previewState] as const });
  const [newFactory, setNewFactory] = useState(false);
  const [about, setAbout] = useState(false);
  const actions = useMemo<ShellActions>(() => ({ onNewFactory: () => setNewFactory(true), onAbout: aboutHandler(tauri, () => setAbout(true)) }), [tauri]);
  const parsed = parseRoute(hash);
  if (parsed.kind === "gallery") return null;
  // One mount point for the sidebar's app-level sheets: factory views return early (board/routines/settings).
  return (
    <ShellActionsContext.Provider value={actions}>
      <ShellRoute parsed={parsed} reg={reg} tauri={tauri} previewState={previewState} call={call} onNewFactory={() => setNewFactory(true)} />
      {newFactory && <NewFactorySheet onClose={() => setNewFactory(false)} />}
      {about && <AboutDialog onClose={() => setAbout(false)} />}
    </ShellActionsContext.Provider>
  );
}

/** Registry → route → All factories / factory views. */
function ShellRoute({ parsed, reg, tauri, previewState, call, onNewFactory }: {
  parsed: ReturnType<typeof parseRoute>;
  reg: { data?: FactoryRow[]; error: unknown; refetch: () => unknown };
  tauri: boolean;
  previewState: string;
  call?: Invoke;
  onNewFactory: () => void;
}) {
  if (parsed.kind === "gallery") return null;

  // Browser preview of the single-factory fixture states (`#inbox?state=killswitch`, `#board?stage=x&state=y`).
  if (!tauri && parsed.kind !== "factories" && parsed.kind !== "default" && parsed.id === null) {
    if (parsed.kind === "detail") return null; // PreviewDetail, Task 8
    return <PreviewFactory kind={parsed.kind} state={previewState} stages={parsed.kind === "board" ? parsed.stages : []} />;
  }

  if (!reg.data) {
    return (
      <AppShell factories={[]}>
        <FactoriesView loading={!reg.error} error={(reg.error as OverviewError | null) ?? null} onRetry={() => void reg.refetch()} onNewFactory={onNewFactory} />
      </AppShell>
    );
  }
  const route = resolveRoute(parsed, reg.data, readLastFactory());
  if (route.kind === "factories") return <LiveFactories rows={reg.data} notice={route.notice} call={call} onNewFactory={onNewFactory} />;
  return <LiveFactory key={route.id} route={route} rows={reg.data} call={call} />;
}
