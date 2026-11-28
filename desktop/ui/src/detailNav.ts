// Detail pages (task, plan, decision): the list Previous / Next walk, the open item's neighbours, keys, Back,
// and facts read from the overview payload. Pure: no window access.
import { planIdOf, releaseTaskIdOf, type PlanTask } from "./actions";
import { decisions } from "./inbox";
import { STAGE_IDS, type Overview, type OverviewItem, type StageId } from "./overview";
import { boardHashFor, detailHash, inboxHash, type DetailFrom, type DetailTarget } from "./routes";

export type SeqEntry = DetailTarget & { title: string };
const same = (a: DetailTarget, b: DetailTarget) => a.type === b.type && a.id === b.id;

/** The page a board row opens: tasks → task page, plans → plan page (bare id); other kinds open nothing. */
export function rowTarget(it: OverviewItem): DetailTarget | null {
  if (it.kind === "task") return { type: "task", id: it.id };
  if (it.kind === "plan") return { type: "plan", id: planIdOf(it.id) };
  return null;
}

/** DOM id of a board row's Details button; returning to the Board focuses the row of the last page shown. */
export const rowDomId = (t: DetailTarget): string => `board-row-${t.type}-${t.id}`;

/** The page a Needs-you decision's Details opens: its task, its plan, else the decision page. */
export function pageTargetOf(item: { id: string; kind: string; task_id?: string }): DetailTarget {
  if (item.kind === "task") return { type: "task", id: item.id };
  if (item.kind === "release") return { type: "task", id: releaseTaskIdOf(item.id) };
  if (item.kind === "plan-stuck" && item.task_id) return { type: "task", id: item.task_id };
  if (item.kind === "plan" || item.kind === "plan-blocked") return { type: "plan", id: planIdOf(item.id) };
  return { type: "decision", id: item.id };
}

/** Board rows that open a page, in board order: selected stages (none = all) in STAGE_IDS order, payload order inside a stage. */
export function boardSequence(data: Overview, stages: StageId[]): SeqEntry[] {
  const shown: readonly StageId[] = stages.length ? STAGE_IDS.filter((s) => stages.includes(s)) : STAGE_IDS;
  return shown.flatMap((sid) =>
    (data.stages.find((b) => b.id === sid)?.items ?? []).flatMap((it) => {
      const target = rowTarget(it);
      return target ? [{ ...target, title: it.title || it.id }] : [];
    }),
  );
}

/** Needs-you decisions in Inbox order, each as the page its Details opens. */
export function inboxSequence(data: Overview): SeqEntry[] {
  return decisions(data).map((it) => ({ ...pageTargetOf(it), title: it.title || it.id }));
}

/** A plan's tasks as full task ids (`<plan>.<task>`), in plan order. With `states`, only tasks already on the board (others have no `task show`). */
export function planSequence(planId: string, list: PlanTask[] | undefined, states?: Record<string, string>): SeqEntry[] {
  return (list ?? []).filter((t) => !states || states[t.id] !== undefined).map((t) => ({ type: "task", id: `${planId}.${t.id}`, title: `${planId}.${t.id}` }));
}

/** The live list for `from`: null while its data is missing; `none` is an empty list. */
export function sequenceFor(from: DetailFrom, data: Overview | undefined, plan: { id: string; task_list?: PlanTask[]; tasks?: Record<string, string> } | null | undefined): SeqEntry[] | null {
  if (from.list === "board") return data ? boardSequence(data, from.stages) : null;
  if (from.list === "inbox") return data ? inboxSequence(data) : null;
  if (from.list === "plan") return plan && plan.id === from.planId ? planSequence(from.planId, plan.task_list, plan.tasks ?? {}) : null;
  return [];
}

export type Neighbours = { list: SeqEntry[]; index: number; prev: SeqEntry | null; next: SeqEntry | null; moved: boolean };

/**
 * Where `current` sits. When it left the live list (moved stage, decided, released), the last list that held it
 * keeps Previous / Next working and `moved` is true. `live` null = still loading. Ends do not wrap.
 */
export function neighbours(live: SeqEntry[] | null, last: SeqEntry[], current: DetailTarget): Neighbours {
  const find = (list: SeqEntry[]) => list.findIndex((e) => same(e, current));
  const inLive = live ? find(live) : -1;
  const inLast = find(last);
  const [list, index] = live && inLive >= 0 ? [live, inLive] : inLast >= 0 ? [last, inLast] : [live ?? [], -1];
  return {
    list,
    index,
    prev: index > 0 ? list[index - 1] : null,
    next: index >= 0 && index + 1 < list.length ? list[index + 1] : null,
    moved: live !== null && inLive < 0,
  };
}

export type PagerMove = "prev" | "next" | "back";

/** Detail-page keys: k = previous, j = next (as in the Inbox), Esc = back. Nothing while typing, with a modifier, or with a dialog open. */
export function pagerKey(key: string, s: { typing: boolean; dialogOpen: boolean; mod: boolean }): PagerMove | null {
  if (s.typing || s.dialogOpen || s.mod) return null;
  return key === "j" ? "next" : key === "k" ? "prev" : key === "Escape" ? "back" : null;
}

export type BackTarget = { kind: "history" } | { kind: "hash"; hash: string };

/** Back: a list goes to its own hash (the label names it); no list goes to the previous history entry, else the Inbox. Callers apply a hash with `location.replace`. */
export function backTarget(from: DetailFrom, factory: string, historyLength: number): BackTarget {
  if (from.list === "board") return { kind: "hash", hash: boardHashFor(factory, from.stages) };
  if (from.list === "plan") return { kind: "hash", hash: detailHash(factory, { type: "plan", id: from.planId }) };
  if (from.list === "inbox") return { kind: "hash", hash: inboxHash(factory) };
  return historyLength > 1 ? { kind: "history" } : { kind: "hash", hash: inboxHash(factory) };
}

export const backLabel = (from: DetailFrom): string =>
  from.list === "board" ? "Back to Pipeline" : from.list === "plan" ? "Back to plan" : from.list === "inbox" ? "Back to Inbox" : "Back";

/** The Needs-you decision about this page (its actions show at the top of the right card), else null. */
export function pendingDecisionFor(data: Overview | undefined, t: DetailTarget): OverviewItem | null {
  if (!data) return null;
  return decisions(data).find((it) => same(pageTargetOf(it), t)) ?? null;
}

/** A task's readable title from the overview (stage rows, off-path rows, recent); else its id. */
export function itemTitle(data: Overview | undefined, taskId: string): string {
  if (!data) return taskId;
  for (const b of [...data.stages, ...data.off_path]) {
    const hit = b.items.find((i) => i.id === taskId);
    if (hit?.title) return hit.title;
  }
  return data.recent.find((r) => r.id === taskId)?.title || taskId;
}

/** A `plan revise` planner is live for this plan (same rule the Inbox panel used). */
export function planRevising(data: Overview | undefined, planId: string): boolean {
  if (!data) return false;
  return data.plans?.[planId]?.status === "revising" || data.off_path.some((b) => b.items.some((i) => i.id === `plan-blocked:${planId}` && i.status === "revising"));
}
