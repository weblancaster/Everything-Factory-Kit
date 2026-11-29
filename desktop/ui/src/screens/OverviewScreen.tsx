import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useQueries, useQuery } from "@tanstack/react-query";
import { FailureStreak, useOverview, type OverviewError, type OverviewItem, type StageId } from "@/overview";
import { createRunner, daemonInstallArgv } from "@/actions";
import { AppShell, ShellActionsContext, type ShellActions, type ShellControls, type ShellFactory } from "@/components/shell/AppShell";
import { decisions, isTypingTarget, needsYouCount, newRequestKey, type RowAction } from "@/inbox";
import { inTauri } from "@/runtime";
import { factoriesQueryOptions, factoryName, isUsable, listOverviewOptions, toRowModel, type FactoryRow } from "@/factories";
import { activityHash, boardHashFor, inboxHash, overviewHash, parseRoute, readLastFactory, resolveRoute, writeLastFactory, detailHash, previewDetailHash, NO_LIST, type AppRoute, type DetailFrom, type DetailTarget, type Resolved } from "@/routes";
import { ActivityView } from "./Activity";
import { DecisionPageView, decisionParts, decisionRelease, type DecisionDetails } from "./DecisionPane";
import { HealthView } from "./Health";
import { InboxView } from "./Inbox";
import { staticTaskLive } from "./task/useTaskLive";
import { previewTaskLive } from "./task/task.fixtures";
import type { ActionError, PlanShow, TaskShow } from "@/actions";
import { mergeControls, previewControls, shellViews, useDecisionActions, useDecisionDetails, useInboxState, useRowActions, useShellControls, useShellFactories } from "./LiveInbox";
import { previewPlanLive, previewPlannerLive } from "./plan/plan.fixtures";
import { ApprovalDialog, type ActionsCtx } from "./NeedsYouActions";
import { BoardView } from "./Board";
import { LiveDetail, taskPageActions, useOnItemShown, usePager } from "./detail/LiveDetail";
import { DetailPager, DetailTopBar, PageFrame, PlanPageView, TaskPageView } from "./detail/DetailPage";
import { useDetailKeys } from "./detail/useDetailKeys";
import { setReturnFocus, useReturnFocus } from "./detail/returnFocus";
import { backLabel, itemTitle, pageTargetOf, pendingDecisionFor, planRevising, rowDomId, sequenceFor, type SeqEntry } from "@/detailNav";
import { postAskFlags, useAwaitingPostAsk } from "@/postAsk";
import { FactoriesView } from "./Factories";
import { LiveMarketplace } from "./Marketplace";
import { NewFactorySheet } from "./NewFactorySheet";
import { openedHash, pickFolder } from "@/setup";
import { AboutDialog, aboutHandler } from "./About";
import { ConnectionDialog } from "./Connection";
import { connectionLabel, loadConnection, newFactoryRemoteNote } from "@/remote";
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

/** Browser preview: `#inbox?state=revise|reviseinbox|revising|full|clear|dunknown|legacy|empty|partial|loading|stale|error|notfactory|killswitch|daemon`; task view: `taskqueued|taskbuilding|taskverifying|taskfailed|taskretry|taskpassed|taskreleased`; plan view: `planreviewing|planwaiting|planrunning`; review stuck: `stuck`; resources: `resmeasuring|resstale|resstopped|resnone`. Pages: `#task/<id>`, `#plan/<id>`, `#decision/<id>` with `from=…&state=…`. */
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
    case "nrempty": return { data: EMPTY };
    case "revise": case "reviseinbox": case "revising": return { data: reviseFixture(state) };
    case "stuck": return { data: stuckFixture() };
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
function FactoryBody({ kind, factoryId, factoryName: name, data, error, loading, stale, staleMinutes, controls, inbox, onOpen, onOpenPlan, rows, onRetry, onDaemon, onTurnOffKillswitch, onNewRequest, hasDraft: draft, call }: {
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
  onOpen: (id: string) => void;
  onOpenPlan: (planId: string) => void;
  rows?: { onRowAction?: InboxRowAction; busyRow?: string | null; error?: ActionError | null };
  onRetry?: () => void;
  onDaemon?: () => void;
  onTurnOffKillswitch?: () => void;
}) {
  const now = new Date();
  if (kind === "health") return { main: <HealthView data={data} error={error} loading={loading} stale={stale} staleMinutes={staleMinutes} onRetry={onRetry} call={call} factory={factoryId} /> };
  if (kind === "activity") return { main: <ActivityView data={data} lastVisit={inbox.lastVisit} now={now} /> };
  return {
    main: (
      <InboxView data={data} error={error} loading={loading} factoryId={factoryId} factoryName={name} controls={controls}
        selected={inbox.selected} onSelect={inbox.select} onOpen={onOpen} onOpenPlan={onOpenPlan}
        onRowAction={rows?.onRowAction} busyRow={rows?.busyRow} rowError={rows?.error} lastVisit={inbox.lastVisit} now={now} activityHref={activityHash(factoryId)}
        onRetry={onRetry} onDaemon={onDaemon} onTurnOffKillswitch={onTurnOffKillswitch} onNewRequest={onNewRequest} hasDraft={draft}
        allClearDismissed={inbox.allClearDismissed} onDismissAllClear={inbox.dismissAllClear} />
    ),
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
  const openPage = (t: DetailTarget, from: DetailFrom = NO_LIST) => go(detailHash(route.id, t, from));
  const openDecision = (id: string) => {
    const it = q.data ? decisions(q.data).find((d) => d.id === id) : undefined;
    if (it) { setReturnFocus(`decision-${id}`); openPage(pageTargetOf(it), { list: "inbox" }); }
  };
  const inbox = useInboxState(route.id, q.data, route.kind === "inbox", openDecision);
  const pageDecision = route.kind === "detail" ? pendingDecisionFor(q.data, route.target) : null;
  const decisionItem = pageDecision;
  const { details, reload } = useDecisionDetails(inner, decisionItem);
  const { actions, dialogs } = useDecisionActions(inner, decisionItem, details, reload);
  const lastList = useRef<{ key: string; list: SeqEntry[] }>({ key: "", list: [] });
  useReturnFocus(route.kind === "board" || route.kind === "inbox", !!q.data);
  const [ks, setKs] = useState(false);
  const daemonRunner = useMemo(() => createRunner(inner.call, inner.factory, inner.onDone), [inner]);
  // No `daemon start` verb exists; `daemon install` (re)loads the agent for both stopped and not installed.
  const onDaemon = () => void daemonRunner.run(daemonInstallArgv());
  const views = shellViews(route.id, q.data);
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
    return shell("pipeline", <BoardView actions={inner} stages={route.stages} onStages={(next) => go(boardHashFor(route.id, next))} data={q.data} error={q.error as OverviewError | null} loading={q.isPending} awaitingPostAsk={awaitingPostAsk} onRetry={() => void q.refetch()} onOpen={(t: DetailTarget) => go(detailHash(route.id, t, { list: "board", stages: route.stages }))} onInbox={() => go(inboxHash(route.id))} />);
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
    loading: q.isPending, stale: q.stale, staleMinutes: Math.floor((Date.now() - q.dataUpdatedAt) / 60000), controls, inbox, onOpen: openDecision, onOpenPlan: (pid: string) => openPage({ type: "plan", id: pid }), rows: rowActions, onRetry: () => void q.refetch(), onDaemon, onTurnOffKillswitch: () => setKs(true), onNewRequest: () => setComposer(true), hasDraft: draftSaved, call: ctx.call,
  });
  return (
    <>
      {shell(route.kind, body.main)}
      {composer && isInbox && <NewRequestComposer key={route.id} ctx={inner} daemon={controls.daemon} onClose={() => setComposer(false)} />}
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

/** Browser preview of one factory view with fixture data and controls (R6). */
function PreviewFactory({ kind, state, stages }: { kind: "inbox" | "activity" | "health" | "board" | "routines" | "settings"; state: string; stages: StageId[] }) {
  const rows = previewRows("many");
  const id = rows[0].id;
  const props = previewProps(state);
  const data = "data" in props ? props.data : undefined;
  const controls = mergeControls(data, previewControls(state));
  const openDecision = (did: string) => {
    const it = data ? decisions(data).find((d) => d.id === did) : undefined;
    if (it) { setReturnFocus("decision-" + did); go(previewDetailHash(pageTargetOf(it), { list: "inbox" }, state)); }
  };
  const inbox = useInboxState(`preview-${id}`, data, kind === "inbox", openDecision);
  useReturnFocus(kind === "board" || kind === "inbox", !!data);
  const nr = previewNewRequest(state);
  const [sheet, setSheet] = useState(nr?.open ?? false);
  const factories = previewFactories(rows, id, data);
  const views = shellViews(id, data);
  const shell = (view: ShellKind, main: ReactNode) => <AppShell factories={factories} current={id} views={views} view={view} controls={controls}>{main}</AppShell>;
  if (kind === "settings") return shell("settings", <ConfigView factoryId={id} {...previewConfig(state)} />);
  if (kind === "routines") return shell("routines", <RoutinesView rows={[]} zone="UTC" />);
  if (kind === "board") {
    return shell("pipeline", <BoardView stages={stages} onStages={(next) => go(`#board${next.length ? `?stage=${next.join(",")}` : ""}${state ? `${next.length ? "&" : "?"}state=${state}` : ""}`)} onBack={() => go("#inbox")} data={previewData(state)} onOpen={(t: DetailTarget) => go(previewDetailHash(t, { list: "board", stages }, state))} onInbox={() => go("#inbox")} />);
  }
  const body = FactoryBody({
    kind, factoryId: id, factoryName: factoryName(rows[0]), data, onNewRequest: () => setSheet(true), hasDraft: nr?.draft ?? false, error: "error" in props ? (props.error as OverviewError) : null, loading: "loading" in props, stale: "stale" in props, staleMinutes: "staleMinutes" in props ? props.staleMinutes : undefined,
    controls, inbox, onOpen: openDecision, onOpenPlan: (pid: string) => go(previewDetailHash({ type: "plan", id: pid }, NO_LIST, state)), onRetry: () => undefined,
  });
  return (
    <>
      {shell(kind, body.main)}
      {nr && sheet && <NewRequestView factoryId={id} text={nr.text} planId="" phase={nr.phase} hasPlanRole={nr.role} daemon={controls.daemon} touched onClose={() => setSheet(false)} planner={nr.phase.kind === "success" ? previewPlannerLive() : null} />}
    </>
  );
}

/** Browser preview of a page: `#task/<id>`, `#plan/<id>`, `#decision/<id>` with `from=…` and `state=…`. Fixture data; the pager walks FULL. */
function PreviewDetail({ route, state }: { route: Extract<AppRoute, { kind: "detail" }>; state: string }) {
  const rows = previewRows("many");
  const id = rows[0].id;
  const data = FULL;
  const { from, target: tg } = route;
  const controls = mergeControls(data, previewControls(state));
  const task = previewTaskLive(state) ?? previewTaskLive("taskbuilding")!;
  const plan = previewPlanLive(state);
  const shown = task.show.status === "ready" ? task.show.data : null;
  const lastList = useRef<{ key: string; list: SeqEntry[] }>({ key: "", list: [] });
  const nav = usePager(from, sequenceFor(from, data, shown?.plan), lastList, tg);
  const item = pendingDecisionFor(data, tg);
  const rowId = from.list === "board" ? rowDomId(tg) : from.list === "inbox" && item ? `decision-${item.id}` : null;
  useOnItemShown(rowId);
  const move = (e: DetailTarget | null) => { if (!e) return false; window.location.replace(previewDetailHash(e, from, state)); return true; };
  const back = () => {
    setReturnFocus(rowId);
    const q = `state=${state}`;
    window.location.replace(from.list === "board" ? `#board?${from.stages.length ? `stage=${from.stages.join(",")}&` : ""}${q}` : from.list === "plan" ? previewDetailHash({ type: "plan", id: from.planId }, NO_LIST, state) : `#inbox?${q}`);
    return true;
  };
  useDetailKeys({ onPrev: () => move(nav.prev), onNext: () => move(nav.next), onBack: back });
  const top = <DetailTopBar backLabel={backLabel(from)} onBack={() => void back()} pager={from.list === "none" ? undefined : <DetailPager nav={nav} onPrev={() => void move(nav.prev)} onNext={() => void move(nav.next)} />} />;
  const release = item ? decisionRelease(data, previewDetails(item), PREVIEW_NOW) : null;
  const parts = item ? decisionParts({ item, details: previewDetails(item), actions: { busy: false }, release, plans: data.plans }) : null;
  const ctas = parts ? <>{parts.footer}{parts.binding}{parts.extras}</> : null;
  const openPlan = (pid: string) => go(previewDetailHash({ type: "plan", id: pid }, NO_LIST, state));
  const body = tg.type === "decision" ? (
    item ? <DecisionPageView item={item} details={previewDetails(item)} actions={{ busy: false }} release={release} plans={data.plans} onOpenPlan={openPlan} top={top} />
      : <PageFrame top={top} kicker="Needs you" title={tg.id} main={<p className="m-0 text-body text-ink-2">This decision no longer waits for you.</p>} />
  ) : tg.type === "task" ? (
    <TaskPageView taskId={tg.id} title={itemTitle(data, tg.id)} live={task} top={top}
      actions={taskPageActions(parts, PREVIEW_CTX, tg.id, shown?.status, item)}
      onOpenPlan={openPlan} onOpenTask={(tid) => go(previewDetailHash({ type: "task", id: tid }, { list: "plan", planId: shown?.plan?.id ?? "self" }, state))} />
  ) : (
    <PlanPageView planId={tg.id} title={(plan.plan.status === "ready" && plan.plan.data.title) || data.plans?.[tg.id]?.title || tg.id} live={plan} revising={planRevising(data, tg.id)} top={top}
      actions={ctas ?? undefined} onOpenTask={(tid) => go(previewDetailHash({ type: "task", id: tid }, { list: "plan", planId: tg.id }, state))} />
  );
  return <AppShell factories={previewFactories(rows, id, data)} current={id} views={shellViews(id, data)} view={from.list === "board" ? "pipeline" : "inbox"} controls={controls}>{body}</AppShell>;
}
const previewFactories = (rows: FactoryRow[], id: string, data?: Overview): ShellFactory[] =>
  rows.map((r) => ({ id: r.id, name: factoryName(r), needsYou: r.id === id && data ? needsYouCount(data) : null, href: inboxHash(r.id), disabled: !isUsable(r) }));
const PREVIEW_CTX = { call: async () => ({}), factory: "preview", onDone: () => undefined };
/** Fixture clock for release evidence (the `relNow` the Inbox release tests use). */
const PREVIEW_NOW = new Date("2026-11-17T23:51:26Z");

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
function LiveFactories({ rows, notice, call, onNewFactory, newFactoryNote }: { rows: FactoryRow[]; notice: boolean; call?: Invoke; onNewFactory?: () => void; newFactoryNote?: string }) {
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
      <FactoriesView rows={models} notice={notice} onNewFactory={onNewFactory} newFactoryNote={newFactoryNote} onOpen={(id) => { writeLastFactory(id); go(overviewHash(id)); }} />
    </AppShell>
  );
}

/** The Marketplace route: a global page, so it renders before the registry resolves (a registry error must not hide it). */
function LiveMarketplaceRoute({ pack, rows, call, canUse, onUse }: { pack: string | null; rows: FactoryRow[]; call?: Invoke; canUse: boolean; onUse: (id: string, name: string) => void }) {
  const factories = useShellFactories(rows, call);
  return (
    <AppShell factories={factories} page="marketplace">
      <LiveMarketplace pack={pack} call={call ?? invoke} canUse={canUse} onUse={onUse} />
    </AppShell>
  );
}

/** App shell below the gallery: registry → route → All factories / Overview / Board. */
export function OverviewScreen({ hash, previewState }: { hash: string; previewState: string }) {
  const tauri = inTauri();
  const call = useMemo<Invoke | undefined>(() => (tauri ? undefined : previewInvoke(previewState)), [tauri, previewState]);
  const reg = useQuery({ ...factoriesQueryOptions(call), queryKey: ["factories", tauri ? "" : previewState] as const });
  /** The New factory sheet: closed, or open (from a pack when `pack` is set). */
  const [newFactory, setNewFactory] = useState<false | { pack?: { id: string; name: string } }>(false);
  const [about, setAbout] = useState(false);
  const [connection, setConnection] = useState(false);
  const conn = useQuery({ queryKey: ["remote_status"], queryFn: () => loadConnection(), enabled: tauri, retry: false });
  const remoteMode = conn.data?.mode === "remote";
  // Remote mode: New factory shows disabled with a note; setup (init, interview) runs only on the computer that hosts the factory.
  const remoteNote = remoteMode ? newFactoryRemoteNote(connectionLabel(conn.data)) : undefined;
  const actions = useMemo<ShellActions>(() => ({
    onNewFactory: remoteMode ? undefined : () => setNewFactory({}),
    newFactoryNote: remoteNote,
    onAbout: aboutHandler(tauri, () => setAbout(true)),
    onConnection: tauri ? () => setConnection(true) : undefined,
    connectionLabel: connectionLabel(conn.data),
    connectionRemote: remoteMode,
  }), [tauri, remoteMode, conn.data]);
  const parsed = parseRoute(hash);
  if (parsed.kind === "gallery") return null;
  // One mount point for the sidebar's app-level sheets: factory views return early (board/routines/settings).
  return (
    <ShellActionsContext.Provider value={actions}>
      <ShellRoute parsed={parsed} reg={reg} tauri={tauri} previewState={previewState} call={call} onNewFactory={remoteMode ? undefined : () => setNewFactory({})} newFactoryNote={remoteNote}
        canUsePack={tauri && !remoteMode} onUsePack={(id, name) => setNewFactory({ pack: { id, name } })} />
      {newFactory && (
        <NewFactorySheet
          pack={newFactory.pack}
          onClose={() => setNewFactory(false)}
          setup={tauri ? { call: invoke, pick: () => pickFolder(), onOpened: (id) => { setNewFactory(false); void reg.refetch(); window.location.hash = openedHash(id); } } : undefined}
        />
      )}
      {about && <AboutDialog onClose={() => setAbout(false)} />}
      {connection && <ConnectionDialog onClose={() => setConnection(false)} />}
    </ShellActionsContext.Provider>
  );
}

/** Registry → route → All factories / factory views. */
function ShellRoute({ parsed, reg, tauri, previewState, call, onNewFactory, newFactoryNote, canUsePack, onUsePack }: {
  parsed: ReturnType<typeof parseRoute>;
  reg: { data?: FactoryRow[]; error: unknown; refetch: () => unknown };
  tauri: boolean;
  previewState: string;
  call?: Invoke;
  onNewFactory?: () => void;
  newFactoryNote?: string;
  /** Use this pack is offered (desktop app, not remote mode, not the browser preview). */
  canUsePack: boolean;
  onUsePack: (id: string, name: string) => void;
}) {
  if (parsed.kind === "gallery") return null;
  if (parsed.kind === "marketplace") return <LiveMarketplaceRoute pack={parsed.pack} rows={reg.data ?? []} call={call} canUse={canUsePack} onUse={onUsePack} />;

  // Browser preview of the single-factory fixture states (`#inbox?state=killswitch`, `#board?stage=x&state=y`).
  if (!tauri && parsed.kind !== "factories" && parsed.kind !== "default" && parsed.id === null) {
    if (parsed.kind === "detail") return <PreviewDetail key={parsed.target.type + ":" + parsed.target.id} route={parsed} state={previewState} />;
    return <PreviewFactory kind={parsed.kind} state={previewState} stages={parsed.kind === "board" ? parsed.stages : []} />;
  }

  if (!reg.data) {
    return (
      <AppShell factories={[]}>
        <FactoriesView loading={!reg.error} error={(reg.error as OverviewError | null) ?? null} onRetry={() => void reg.refetch()} onNewFactory={onNewFactory} newFactoryNote={newFactoryNote} />
      </AppShell>
    );
  }
  const route = resolveRoute(parsed, reg.data, readLastFactory());
  if (route.kind === "factories") return <LiveFactories rows={reg.data} notice={route.notice} call={call} onNewFactory={onNewFactory} newFactoryNote={newFactoryNote} />;
  return <LiveFactory key={route.id} route={route} rows={reg.data} call={call} />;
}
