import type { OverviewBucket, OverviewItem, OverviewRecent, StageId } from "@/overview";

/** Max items listed under a selected pipeline stage. */
export const STAGE_ITEM_LIMIT = 5;

/** First stage with items, else planning. */
export function defaultStage(stages: OverviewBucket<StageId>[]): StageId {
  return stages.find((s) => s.count > 0)?.id ?? "planning";
}

/** The user's pick survives a refresh (even when it empties); no pick or an unknown id falls back to the default. */
export function keepSelection(prev: StageId | null | undefined, stages: OverviewBucket<StageId>[]): StageId {
  return prev && stages.some((s) => s.id === prev) ? prev : defaultStage(stages);
}

/** Arrow/Home/End roving index; ArrowLeft/ArrowRight wrap. Other keys keep the index. */
export function nextTab(index: number, key: string, length = 6): number {
  if (length <= 0) return 0;
  switch (key) {
    case "ArrowRight": return (index + 1) % length;
    case "ArrowLeft": return (index - 1 + length) % length;
    case "Home": return 0;
    case "End": return length - 1;
    default: return index;
  }
}

/** Items shown under a stage and how many more the board holds. */
export function stageItems(stage: OverviewBucket<StageId>): { shown: OverviewItem[]; more: number } {
  const shown = stage.items.slice(0, STAGE_ITEM_LIMIT);
  return { shown, more: Math.max(0, stage.count - shown.length) };
}


/** What the drawer keeps of the clicked row, so it survives the row leaving `recent` on a refresh. */
export type DrawerSnapshot = { id: string; title: string; planId: string; pr: number | null; status: string };

export function drawerSnapshot(row: OverviewRecent): DrawerSnapshot {
  return { id: row.id, title: row.title, planId: row.plan_id, pr: row.pr, status: row.status };
}

/** Minutes per task from tasks/hour; null when there is no throughput. */
export function minutesPerTask(perHour: number | null | undefined): number | null {
  return perHour && Number.isFinite(perHour) && perHour > 0 ? Math.round(60 / perHour) : null;
}

export const minutesSeries = (perHour: number[]): (number | null)[] => perHour.map(minutesPerTask);

/** Change in minutes per task over the window (negative = faster); null when either end has no throughput. */
export function minutesDelta(perHour: number, deltaPerHour: number): number | null {
  const now = minutesPerTask(perHour);
  const before = minutesPerTask(perHour - deltaPerHour);
  return now === null || before === null ? null : now - before;
}
