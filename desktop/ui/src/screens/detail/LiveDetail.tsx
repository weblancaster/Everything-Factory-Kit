import { useEffect, type MutableRefObject, type ReactNode } from "react";
import type { TaskAction } from "@/actions";
import { backLabel, backTarget, itemTitle, neighbours, planRevising, sequenceFor, type SeqEntry } from "@/detailNav";
import type { Overview, OverviewItem } from "@/overview";
import { detailHash, NO_LIST, type DetailTarget, type Resolved } from "@/routes";
import { Loading } from "../Detail";
import { DecisionPageView, decisionParts, decisionRelease, type CtaParts, type DecisionActions, type DecisionDetails } from "../DecisionPane";
import type { ActionsCtx } from "../NeedsYouActions";
import { TaskActions, visibleTaskActions } from "../TaskActions";
import { usePlanLive } from "../plan/usePlanLive";
import { useNow, useTaskLive } from "../task/useTaskLive";
import { DetailPager, DetailTopBar, PageFrame, PlanPageView, TaskPageView } from "./DetailPage";
import { useDetailKeys } from "./useDetailKeys";
import { setReturnFocus } from "./returnFocus";

export type DetailRoute = Extract<Resolved, { kind: "detail" }>;
/** The Needs-you decision about this page, with its loaded evidence and wired buttons (LiveFactory owns both hooks). */
export type PageDecision = { item: OverviewItem; details: DecisionDetails; actions: DecisionActions } | null;
/** The list snapshot kept across items; reset when the page is opened from another list. */
export type LastList = MutableRefObject<{ key: string; list: SeqEntry[] }>;
const go = (hash: string) => { window.location.hash = hash; };

/** Task actions a pending decision already offers on this page. */
export const skipFor = (d: OverviewItem | null): TaskAction[] => (!d ? [] : d.kind === "release" ? ["release"] : ["unblock", "cancel"]);

/**
 * The task page's CTAs (top of the right card): one row with the decision's buttons, then the task actions the
 * decision does not cover; then the decision's reason, binding line and notes. Undefined when there is
 * nothing to show, so PageFrame renders no empty CTA block.
 */
export function taskPageActions(parts: CtaParts | null, ctx: ActionsCtx, taskId: string, status: string | undefined, decision: OverviewItem | null): ReactNode {
  const skip = skipFor(decision);
  const own = status !== undefined && visibleTaskActions(status, skip).length > 0 ? <TaskActions ctx={ctx} taskId={taskId} status={status} skip={skip} /> : null;
  if (!parts && !own) return undefined;
  return (
    <>
      <div data-cta-row className="flex flex-wrap items-center gap-2">{parts?.buttons}{own}</div>
      {parts?.reason}{parts?.binding}{parts?.extras}
    </>
  );
}

/** Previous / Next over `from`'s list, with the list kept across items in `lastList` (scoped to `from`). */
export function usePager(from: DetailRoute["from"], live: SeqEntry[] | null, lastList: LastList, current: DetailTarget) {
  const key = JSON.stringify(from);
  if (lastList.current.key !== key) lastList.current = { key, list: [] };
  const nav = neighbours(live, lastList.current.list, current);
  lastList.current.list = nav.list;
  return nav;
}

/** Once per item (the page is keyed): remember the list row, focus the title, scroll to the top. */
export function useOnItemShown(rowId: string | null) {
  useEffect(() => {
    setReturnFocus(rowId);
    document.getElementById("detail-title")?.focus({ preventScroll: true });
    document.querySelector("main")?.scrollTo(0, 0);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per item (keyed)
}

/**
 * A task, plan or decision page with live data. Mounted with a key per item, so nothing carries over between items.
 * Previous / Next and Back-to-list replace the history entry; opening another page pushes one.
 */
export function LiveDetail({ route, ctx, data, decision, lastList, rowIdFor }: {
  route: DetailRoute; ctx: ActionsCtx; data?: Overview; decision: PageDecision; lastList: LastList; rowIdFor: (t: DetailTarget) => string | null;
}) {
  const f = route.id;
  const tg = route.target;
  const task = useTaskLive(ctx, tg.type === "task" ? tg.id : "");
  const plan = usePlanLive(ctx, tg.type === "plan" ? tg.id : "");
  const decisionNow = useNow(tg.type === "decision");
  const shown = task.show.status === "ready" ? task.show.data : null;
  const nav = usePager(route.from, sequenceFor(route.from, data, shown?.plan), lastList, tg);
  useOnItemShown(rowIdFor(tg));
  const move = (e: SeqEntry | null) => { if (!e) return false; window.location.replace(detailHash(f, e, route.from)); return true; };
  const back = () => {
    setReturnFocus(rowIdFor(tg)); // data has loaded by now; the mount-time id may have been null
    const b = backTarget(route.from, f, window.history.length);
    if (b.kind === "history") window.history.back();
    else window.location.replace(b.hash);
    return true;
  };
  useDetailKeys({ onPrev: () => move(nav.prev), onNext: () => move(nav.next), onBack: back });
  const pager = route.from.list === "none" ? undefined : <DetailPager nav={nav} onPrev={() => void move(nav.prev)} onNext={() => void move(nav.next)} />;
  const top = <DetailTopBar backLabel={backLabel(route.from)} onBack={() => void back()} pager={pager} />;
  const openPlan = (pid: string) => go(detailHash(f, { type: "plan", id: pid }, NO_LIST));
  const release = decision && data ? decisionRelease(data, decision.details, new Date()) : null;
  const parts = decision ? decisionParts({ item: decision.item, details: decision.details, actions: decision.actions, release, plans: data?.plans, onOpenPlan: openPlan }) : null;
  const ctas = parts ? <>{parts.footer}{parts.binding}{parts.extras}</> : null;
  if (tg.type === "decision") {
    if (!data) return <PageFrame top={top} kicker="Needs you" title={tg.id} main={<Loading what="decision" />} />;
    if (!decision) return <PageFrame top={top} kicker="Needs you" title={tg.id} main={<p className="m-0 text-body text-ink-2">This decision no longer waits for you.</p>} />;
    return <DecisionPageView item={decision.item} details={decision.details} actions={decision.actions} release={release} plans={data.plans} onOpenPlan={openPlan} top={top} now={decisionNow} />;
  }
  if (tg.type === "task") {
    const planId = shown?.plan?.id;
    return (
      <TaskPageView taskId={tg.id} title={itemTitle(data, tg.id)} live={task} top={top}
        actions={taskPageActions(parts, ctx, tg.id, shown?.status, decision?.item ?? null)}
        onOpenPlan={openPlan}
        onOpenTask={(tid) => go(detailHash(f, { type: "task", id: tid }, planId ? { list: "plan", planId } : NO_LIST))} />
    );
  }
  const title = (plan.plan.status === "ready" && plan.plan.data.title) || data?.plans?.[tg.id]?.title || tg.id;
  return (
    <PlanPageView planId={tg.id} title={title} live={plan} revising={planRevising(data, tg.id)} top={top} actions={ctas ?? undefined}
      onOpenTask={(tid) => go(detailHash(f, { type: "task", id: tid }, { list: "plan", planId: tg.id }))} />
  );
}
