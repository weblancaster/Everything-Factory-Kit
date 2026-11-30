import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronsLeft, ChevronsRight, Ellipsis } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { IconButton } from "@/components/ds/IconButton";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { boardColumns, type BoardCard, type BoardFlag } from "@/board";
import { decisionKind, KIND_META, planChipFor, planLabel } from "@/inbox";
import { STAGE_IDS, type Overview, type OverviewError, type OverviewEvidence, type OverviewItem, type StageId } from "@/overview";
import type { TaskAction } from "@/actions";
import { TaskActions, visibleTaskActions } from "./TaskActions";
import { rowDomId, rowTarget } from "@/detailNav";
import type { DetailTarget } from "@/routes";
import { ReleaseTask, type ActionsCtx } from "./NeedsYouActions";
import { PlanChip } from "./PlanChip";
import { STAGE_META, ago, fmtCount } from "./Overview";
import { itemStatus } from "@/time";
import { postAskGate } from "@/postAsk";

export const boardHash = (id: StageId) => `#board?stage=${id}`;

/** Cards a column renders before "Show <n>". The overview carries up to 500 items per bucket (internal/overview MaxItems). */
export const BOARD_CARD_LIMIT = 50;

/** The cards a column renders: the first BOARD_CARD_LIMIT (flagged cards come first), or all when expanded. */
export function visibleCards<T>(cards: T[], showAll: boolean): T[] {
  return showAll || cards.length <= BOARD_CARD_LIMIT ? cards : cards.slice(0, BOARD_CARD_LIMIT);
}

/** Stage id from `#board?stage=<id>`; null when missing or unknown. */
export function stageFromHash(hash: string): StageId | null {
  const m = hash.match(/[?&]stage=([a-z_]+)/);
  const id = m?.[1];
  return id && (STAGE_IDS as readonly string[]).includes(id) ? (id as StageId) : null;
}

export type BoardViewProps = {
  /** Expanded columns (any subset); empty = all six. The rest render as rails. */
  stages: StageId[];
  /** Collapse / expand: called with the next set of expanded columns (empty = all). Collapse buttons and rails' expand buttons are hidden when absent. */
  onStages?: (next: StageId[]) => void;
  data?: Overview;
  error?: OverviewError | null;
  loading?: boolean;
  /** "Back to overview" button; omitted inside the sidebar shell. */
  onBack?: () => void;
  /** Overview / Board / Routines tab strip, under the title. */
  tabs?: ReactNode;
  /** Task actions and the read-only drawer; absent in the browser preview. */
  actions?: ActionsCtx;
  /** A request was just sent and no overview fetch has succeeded since (see postAsk.ts). */
  awaitingPostAsk?: boolean;
  /** Retry button on the post-ask error state. */
  onRetry?: () => void;
  /** Opens the task or plan page of a card; absent = cards are not clickable. */
  onOpen?: (target: DetailTarget) => void;
  /** "<n> more in Inbox" header button (decisions with no card on the board); absent = hidden. */
  onInbox?: () => void;
};

/** Next selection after toggling `id`; deselecting the last chip (or picking everything) resets to All ([]). */
export function toggleStage(current: StageId[], id: StageId): StageId[] {
  const set = new Set(current.length ? current : STAGE_IDS);
  if (current.length === 0) return [id];
  if (set.has(id)) set.delete(id);
  else set.add(id);
  const next = STAGE_IDS.filter((s) => set.has(s));
  return next.length === STAGE_IDS.length ? [] : next;
}

const FLAG_BADGE: Record<BoardFlag, { label: string; tone: BadgeTone }> = {
  needs_you: { label: "Needs you", tone: "human" },
  retrying: { label: "Retrying", tone: "warn" },
  blocked: { label: "Blocked", tone: "bad" },
};

/** Decision badge on a card: plan decisions use the Inbox label; an effect reads "Approve effect" here. */
function decisionBadge(d: OverviewItem): { label: string; tone: BadgeTone } | null {
  const kind = decisionKind(d);
  if (kind === "effect") return { label: "Approve effect", tone: "warn" };
  if (kind === "plan" || kind === "plan-blocked" || kind === "plan-stuck" || kind === "release") return KIND_META[kind];
  return null;
}

/** Evidence on a Passed card, shortened from the release checklist. */
export function evidenceBadges(ev: OverviewEvidence): { tone: BadgeTone; label: string }[] {
  const out: { tone: BadgeTone; label: string }[] = [ev.gates_passed ? { tone: "ok", label: "Gates passed" } : { tone: "bad", label: "Gates failed" }];
  out.push(ev.merges_clean === null ? { tone: "pending", label: "Merge not checked" } : ev.merges_clean ? { tone: "ok", label: "Merges cleanly" } : { tone: "bad", label: "Conflicts" });
  if (ev.overlaps.length > 0) out.push({ tone: "warn", label: `Overlaps ${ev.overlaps.length}` });
  return out;
}

function CardMenu({ card, ctx, skip }: { card: BoardCard; ctx: ActionsCtx; skip: TaskAction[] }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Actions for ${card.item.id}`}
          title="Actions"
          className="relative z-10 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-pill text-ink-2 hover:bg-panel hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-focus"
        >
          <Ellipsis aria-hidden="true" className="stroke-icon size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={`Actions for ${card.item.id}`} className="flex w-auto max-w-72 flex-wrap items-center gap-2 bg-card p-3 text-ink">
        <TaskActions ctx={ctx} taskId={card.item.id} status={card.item.status} skip={skip} />
      </PopoverContent>
    </Popover>
  );
}

type CardProps = { card: BoardCard; data: Overview; actions?: ActionsCtx; onOpen?: (target: DetailTarget) => void };

function CardView({ card, data, actions, onOpen }: CardProps) {
  const { item, stage, flag, decisions, target } = card;
  const st = itemStatus(stage, item);
  const when = ago(item.since, data.generated_at);
  const title = item.title || item.id;
  const releaseVisible = !!actions && decisions.some((d) => decisionKind(d) === "release");
  const skip: TaskAction[] = releaseVisible ? ["release"] : [];
  const hasMenu = !!actions && item.kind === "task" && visibleTaskActions(item.status, skip).length > 0;
  const badges: { label: string; tone: BadgeTone }[] = [];
  if (flag) badges.push(FLAG_BADGE[flag]);
  for (const d of decisions) {
    const b = decisionBadge(d);
    if (b) badges.push(b);
  }
  if (item.kind === "plan" && item.status === "revising") badges.push({ label: "Revising", tone: "running" });
  if (item.kind === "plan" && item.status === "review_stuck" && !badges.some((b) => b.label === "Review stuck")) badges.push({ label: "Review stuck", tone: "bad" });
  if (stage === "passed" && item.evidence) badges.push(...evidenceBadges(item.evidence));
  const pid = planChipFor(item);
  const open = target && onOpen ? target : null;
  return (
    <li data-board-card={target ? `${target.type}-${target.id}` : item.id} className="relative m-0 flex list-none flex-col gap-2 rounded-md border border-line bg-card p-3 text-ink hover:bg-panel">
      <div className="flex min-w-0 items-center gap-2">
        <StatusIcon status={st.status} label={st.label} />
        <span className="min-w-0 flex-1 truncate font-mono text-caption text-ink-2">{item.id}</span>
        {when && <span className="shrink-0 text-caption text-ink-2">{when}</span>}
        {hasMenu && actions && <CardMenu card={card} ctx={actions} skip={skip} />}
      </div>
      {open ? (
        <button
          type="button"
          id={rowDomId(open)}
          onClick={() => onOpen?.(open)}
          className="m-0 line-clamp-2 min-w-0 cursor-pointer border-0 bg-transparent p-0 text-left text-label font-medium text-ink after:absolute after:inset-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-focus"
        >
          {title}
        </button>
      ) : (
        <p className="m-0 line-clamp-2 min-w-0 text-label font-medium text-ink">{title}</p>
      )}
      {badges.length > 0 && (
        <div className="flex min-w-0 flex-wrap gap-1.5">
          {badges.map((b) => <Badge key={b.label} tone={b.tone}>{b.label}</Badge>)}
        </div>
      )}
      {((pid && onOpen) || releaseVisible) && (
        <div className="relative z-10 flex min-w-0 flex-wrap items-center gap-2">
          {pid && onOpen && <PlanChip planId={pid} label={planLabel(data, pid)} onOpen={(id) => onOpen({ type: "plan", id })} />}
          {releaseVisible && actions && <ReleaseTask ctx={actions} taskId={item.id} />}
        </div>
      )}
    </li>
  );
}

type ColumnProps = { id: string; label: string; sub: string; count: number; cards: BoardCard[]; data: Overview; actions?: ActionsCtx; onOpen?: (target: DetailTarget) => void; onCollapse?: () => void; collapseDisabled?: boolean };

function ColumnView({ id, label, sub, count, cards, data, actions, onOpen, onCollapse, collapseDisabled }: ColumnProps) {
  const [all, setAll] = useState(false);
  const capped = cards.length > BOARD_CARD_LIMIT;
  // A column that drops back under the cap forgets "show all", so it is capped again when it regrows.
  useEffect(() => {
    if (!capped) setAll(false);
  }, [capped]);
  const shown = visibleCards(cards, all);
  return (
    <section data-board-column={id} aria-label={label} className="flex max-h-dvh w-68 shrink-0 flex-col rounded-lg border border-line bg-panel">
      <header className="flex min-w-0 flex-col gap-0.5 px-3 pt-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="m-0 min-w-0 flex-1 truncate text-body font-semibold text-ink">{label}</h2>
          <Badge tone="neutral">{fmtCount(count)}</Badge>
          {onCollapse && <IconButton size="sm" variant="ghost" label={`Collapse ${label}`} icon={<ChevronsLeft className="stroke-icon" />} disabled={collapseDisabled} onClick={onCollapse} />}
        </div>
        <p className="m-0 truncate text-caption text-ink-2">{sub}</p>
      </header>
      {cards.length === 0 ? (
        <p className="m-0 p-3 text-caption text-ink-2">Nothing in this stage</p>
      ) : (
        <ul data-board-items className="m-0 flex min-h-0 flex-col gap-2 overflow-y-auto p-3">
          {shown.map((c) => <CardView key={`${c.item.kind}:${c.item.id}`} card={c} data={data} actions={actions} onOpen={onOpen} />)}
        </ul>
      )}
      {capped && (
        <div className="px-3 pb-3">
          <Button size="sm" variant="secondary" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show ${fmtCount(cards.length)}`}</Button>
        </div>
      )}
      {count > shown.length && <p className="m-0 px-3 pb-3 text-caption text-ink-2">{`Showing ${fmtCount(shown.length)} of ${fmtCount(count)}`}</p>}
    </section>
  );
}

function RailView({ id, label, count, onExpand }: { id: string; label: string; count: number; onExpand?: () => void }) {
  return (
    <section data-board-rail={id} aria-label={label} className="flex w-11 shrink-0 flex-col items-center gap-2 rounded-lg border border-line bg-panel py-2">
      {onExpand && <IconButton size="sm" variant="ghost" label={`Expand ${label}`} icon={<ChevronsRight className="stroke-icon" />} onClick={onExpand} />}
      <Badge tone="neutral">{fmtCount(count)}</Badge>
      <span className="[writing-mode:vertical-rl] text-label font-semibold text-ink-2">{label}</span>
    </section>
  );
}

function SkeletonColumns() {
  return (
    <div aria-busy="true" className="flex gap-3 overflow-x-auto pb-2">
      {STAGE_IDS.map((id) => (
        <div key={id} className="flex w-68 shrink-0 flex-col gap-2 rounded-lg border border-line bg-panel p-3">
          {Array.from({ length: 3 }, (_, i) => <div key={i} data-skeleton className="skeleton h-16 rounded-md bg-card" />)}
        </div>
      ))}
    </div>
  );
}

/**
 * The Board: one column per stage, flagged (needs you / retrying / blocked) tasks on top of the column they were in.
 * Items come from the overview payload (Go `internal/overview` classifies); `boardColumns` only places them.
 */
export function BoardView({ stages, onStages, data, error, loading, onBack, tabs, actions, awaitingPostAsk, onRetry, onOpen, onInbox }: BoardViewProps) {
  const [showCancelled, setShowCancelled] = useState(false);
  const expanded = STAGE_IDS.filter((id) => stages.length === 0 || stages.includes(id));
  const back = onBack && (
    <Button size="sm" onClick={onBack}>
      <ArrowLeft aria-hidden="true" className="stroke-icon size-4" />
      Back to overview
    </Button>
  );
  const gate = postAskGate(!!awaitingPostAsk, { hasData: !!data, failed: !!error });
  let body: ReactNode;
  let subline: string | null = null;
  let inboxCount = 0;
  if (gate.view === "loading") body = <SkeletonColumns />;
  else if (gate.view === "error") body = <EmptyState tone="error" title="Couldn't load the board." action={<Button size="sm" onClick={onRetry}>Retry</Button>} />;
  else if (!data && error) body = <EmptyState tone="error" title={`Couldn't read the factory. ${error.code}`} description={error.remediation ?? error.message} />;
  else if (!data) body = <SkeletonColumns />;
  else {
    const { columns, inbox } = boardColumns(data);
    inboxCount = inbox.length;
    const attention = ["needs_you", "retrying", "blocked"].reduce((n, id) => n + (data.off_path.find((b) => b.id === id)?.count ?? 0), 0);
    subline = `${fmtCount(data.metrics.in_flight)} in flight · ${fmtCount(attention)} ${attention === 1 ? "needs" : "need"} attention`;
    const cancelled = data.off_path.find((b) => b.id === "cancelled");
    const cancelledCards: BoardCard[] = (cancelled?.items ?? []).map((item) => ({ item, stage: "released", flag: null, decisions: [], target: rowTarget(item) }));
    body = (
      <div data-board className="flex min-w-0 items-start gap-3 overflow-x-auto pb-2">
        {columns.map((c) =>
          expanded.includes(c.id) ? (
            <ColumnView key={c.id} id={c.id} label={STAGE_META[c.id].label} sub={STAGE_META[c.id].sub} count={c.count} cards={c.cards} data={data} actions={actions} onOpen={onOpen}
              onCollapse={onStages && (() => onStages(toggleStage(expanded, c.id)))} collapseDisabled={expanded.length === 1} />
          ) : (
            <RailView key={c.id} id={c.id} label={STAGE_META[c.id].label} count={c.count} onExpand={onStages && (() => onStages(toggleStage(expanded, c.id)))} />
          ),
        )}
        {showCancelled && <ColumnView id="cancelled" label="Cancelled (7d)" sub="stopped in the last 7 days" count={cancelled?.count ?? 0} cards={cancelledCards} data={data} actions={actions} onOpen={onOpen} />}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-4 text-ink">
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-2">
          <h1 className="m-0 truncate text-title leading-tight font-semibold tracking-tight text-ink">Board</h1>
          {subline && <p data-board-subline className="m-0 text-label text-ink-2">{subline}</p>}
          {tabs}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {onInbox && inboxCount > 0 && <Button size="sm" variant="secondary" onClick={onInbox}>{`${fmtCount(inboxCount)} more in Inbox`}</Button>}
          {data && <Button size="sm" variant={showCancelled ? "primary" : "secondary"} pressed={showCancelled} onClick={() => setShowCancelled((v) => !v)}>Show cancelled</Button>}
          {back}
        </div>
      </header>
      {body}
    </div>
  );
}
