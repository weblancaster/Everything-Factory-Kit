// Pipeline board model: six stage columns from the overview payload. Pure; Go classifies, nothing is recounted
// except the flagged off-path tasks that are added to the column of the stage they were in.
import { planIdOf, releaseTaskIdOf } from "./actions";
import { rowTarget } from "./detailNav";
import { decisionKind } from "./inbox";
import { STAGE_IDS, type Overview, type OverviewItem, type StageId } from "./overview";
import type { DetailTarget } from "./routes";

export type BoardFlag = "needs_you" | "retrying" | "blocked";
const FLAGS: readonly BoardFlag[] = ["needs_you", "retrying", "blocked"];

export type BoardCard = {
  item: OverviewItem;
  stage: StageId;
  /** Off-path state of a task shown in the column of the stage it was in; null on plain stage items. */
  flag: BoardFlag | null;
  /** Needs-you decisions about this card (plan approval, effect, release). */
  decisions: OverviewItem[];
  /** The existing page the card opens; null for kinds without a page. */
  target: DetailTarget | null;
};

export type BoardColumn = { id: StageId; count: number; cards: BoardCard[] };

const STRIP_REVIEW_STUCK = "review-stuck:";
const planOfDecision = (d: OverviewItem): string => d.plan_id || (d.id.startsWith(STRIP_REVIEW_STUCK) ? d.id.slice(STRIP_REVIEW_STUCK.length) : planIdOf(d.id));

/**
 * Columns in STAGE_IDS order. A flagged task (needs_you, retrying, blocked) sits at the top of the column of its `stage`.
 * Decisions without a card on the board, and flagged tasks without a `stage` (older efk), land in `inbox`.
 */
export function boardColumns(data: Overview): { columns: BoardColumn[]; inbox: OverviewItem[] } {
  const card = (item: OverviewItem, stage: StageId, flag: BoardFlag | null): BoardCard => ({ item, stage, flag, decisions: [], target: rowTarget(item) });
  const stageCards = new Map<StageId, BoardCard[]>(STAGE_IDS.map((id) => [id, (data.stages.find((s) => s.id === id)?.items ?? []).map((it) => card(it, id, null))]));
  const flagged = new Map<StageId, BoardCard[]>(STAGE_IDS.map((id) => [id, []]));
  // Items that may need a host card or the inbox, in payload order: needs_you first, then retrying, then blocked.
  const pending: OverviewItem[] = [];

  for (const flag of FLAGS) {
    for (const it of data.off_path.find((b) => b.id === flag)?.items ?? []) {
      if (it.kind === "task") {
        if (it.stage && flagged.has(it.stage)) flagged.get(it.stage)!.push(card(it, it.stage, flag));
        else if (flag !== "needs_you" || decisionKind(it) !== null) pending.push(it);
      } else if (flag === "needs_you" && decisionKind(it) !== null) pending.push(it);
    }
  }

  const columns: BoardColumn[] = STAGE_IDS.map((id) => ({
    id,
    count: (data.stages.find((s) => s.id === id)?.count ?? 0) + flagged.get(id)!.length,
    cards: [...flagged.get(id)!, ...stageCards.get(id)!],
  }));
  const all = columns.flatMap((c) => c.cards);

  const inbox: OverviewItem[] = [];
  for (const d of pending) {
    if (d.kind === "task") {
      inbox.push(d);
      continue;
    }
    const kind = decisionKind(d);
    let host: BoardCard | undefined;
    if (kind === "plan" || kind === "plan-blocked" || kind === "plan-stuck") {
      const pid = planOfDecision(d);
      host = all.find((c) => c.stage === "planning" && c.item.kind === "plan" && c.item.id === pid);
    } else if (kind === "effect") {
      if (d.task_id) host = all.find((c) => c.item.kind === "task" && c.item.id === d.task_id);
    } else if (kind === "release") {
      const tid = releaseTaskIdOf(d.id);
      host = all.find((c) => c.stage === "passed" && c.item.kind === "task" && c.item.id === tid);
    }
    if (host) host.decisions.push(d);
    else inbox.push(d);
  }
  return { columns, inbox };
}
