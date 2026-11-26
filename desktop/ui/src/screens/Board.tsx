import type { ReactNode } from "react";
import { ArrowLeft, FileText } from "lucide-react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { ListRow } from "@/components/ds/ListRow";
import { Panel } from "@/components/ds/Panel";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { STAGE_IDS, type Overview, type OverviewItem, type OverviewError, type StageId } from "@/overview";
import { TaskActions } from "./TaskActions";
import { rowDomId, rowTarget } from "@/detailNav";
import type { DetailTarget } from "@/routes";
import type { ActionsCtx } from "./NeedsYouActions";
import { STAGE_META, ago, fmtCount } from "./Overview";
import { itemStatus } from "@/time";
import { postAskGate } from "@/postAsk";

export const boardHash = (id: StageId) => `#board?stage=${id}`;

/** Stage id from `#board?stage=<id>`; null when missing or unknown. */
export function stageFromHash(hash: string): StageId | null {
  const m = hash.match(/[?&]stage=([a-z_]+)/);
  const id = m?.[1];
  return id && (STAGE_IDS as readonly string[]).includes(id) ? (id as StageId) : null;
}

export type BoardViewProps = {
  /** Selected stages (any subset); empty = all stages. */
  stages: StageId[];
  /** Chip toggles: called with the next selection (empty = all). Chips are hidden when absent. */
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
  /** Details button on task and plan rows; absent = no Details. */
  onOpen?: (target: DetailTarget) => void;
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

function StageSection({ bucket, data, actions, onOpen }: { bucket: Overview["stages"][number]; data: Overview; actions?: ActionsCtx; onOpen?: (target: DetailTarget) => void }) {
  const meta = STAGE_META[bucket.id];
  return (
    <Panel title={meta.label} subtitle={`${meta.sub} · ${fmtCount(bucket.count)} items`}>
      {bucket.count === 0 ? (
        <EmptyState title="Nothing in this stage" description={meta.sub} />
      ) : (
        <>
          <ul data-board-items className="m-0 p-0">
            {bucket.items.map((it) => {
              const st = itemStatus(bucket.id, it);
              const kind = it.kind === "task" ? it.id : it.kind;
              const when = ago(it.since, data.generated_at);
              const target = onOpen ? rowTarget(it) : null;
              const details = target && onOpen ? <Button id={rowDomId(target)} size="sm" variant="ghost" onClick={() => onOpen(target)}>Details<span className="sr-only">{` ${it.title || it.id}`}</span></Button> : null;
              return (
                <ListRow
                  key={it.id}
                  title={it.title || it.id}
                  subtitle={when ? `${kind} · ${when}` : kind}
                  media={<FileText aria-hidden="true" className="stroke-icon size-4" />}
                  trailing={
                    it.kind === "task" ? (
                      <>
                        {actions && <TaskActions ctx={actions} taskId={it.id} status={it.status} />}
                        {details}
                        <StatusIcon status={st.status} label={st.label} />
                      </>
                    ) : (
                      <>
                        {it.kind === "plan" && it.status === "review_stuck" && <Badge tone="bad">Review stuck</Badge>}
                        {it.kind === "plan" && it.status === "revising" && <Badge tone="running">Revising</Badge>}
                        {details}
                      </>
                    )
                  }
                />
              );
            })}
          </ul>
          {bucket.count > bucket.items.length && <p className="m-0 text-caption text-ink-2">{`Showing ${bucket.items.length} of ${fmtCount(bucket.count)}`}</p>}
        </>
      )}
    </Panel>
  );
}

/**
 * Board filtered to a set of stages. Items come straight from the overview payload's
 * stage buckets (Go `internal/overview` classifies; nothing is re-derived here).
 */
export function BoardView({ stages, onStages, data, error, loading, onBack, tabs, actions, awaitingPostAsk, onRetry, onOpen }: BoardViewProps) {
  const selected = STAGE_IDS.filter((id) => stages.includes(id));
  const shown = selected.length ? selected : STAGE_IDS;
  const back = onBack && (
    <Button size="sm" onClick={onBack}>
      <ArrowLeft aria-hidden="true" className="stroke-icon size-4" />
      Back to overview
    </Button>
  );
  const countOf = (id: StageId) => data?.stages.find((s) => s.id === id)?.count;
  const chips = onStages && (
    <div role="group" aria-label="Filter by stage" data-stage-filter className="flex min-w-0 flex-wrap items-center gap-2">
      <Button size="sm" variant={selected.length === 0 ? "primary" : "secondary"} pressed={selected.length === 0} onClick={() => onStages([])} className="focus-visible:ring-2 focus-visible:ring-accent">
        All
      </Button>
      {STAGE_IDS.map((id) => {
        const on = selected.includes(id);
        const n = countOf(id);
        return (
          <Button key={id} size="sm" variant={on ? "primary" : "secondary"} pressed={on} onClick={() => onStages(toggleStage(selected, id))} className="focus-visible:ring-2 focus-visible:ring-accent">
            {STAGE_META[id].label}
            {n !== undefined && <Badge tone="neutral" className="ml-0.5">{fmtCount(n)}</Badge>}
          </Button>
        );
      })}
    </div>
  );
  const gate = postAskGate(!!awaitingPostAsk, { hasData: !!data, failed: !!error });
  const skeleton = (
    <ul aria-busy="true" className="m-0 flex flex-col gap-2 p-0">
      {Array.from({ length: 6 }, (_, i) => <li key={i} data-skeleton className="skeleton h-12 list-none rounded-md bg-panel" />)}
    </ul>
  );
  let body;
  if (gate.view === "loading") body = skeleton;
  else if (gate.view === "error") body = <EmptyState tone="error" title="Couldn't load the pipeline." action={<Button size="sm" onClick={onRetry}>Retry</Button>} />;
  else if (!data && error) body = <EmptyState tone="error" title={`Couldn't read the factory. ${error.code}`} description={error.remediation ?? error.message} />;
  else if (!data) body = skeleton;
  else
    body = (
      <>
        {shown.map((id) => {
          const bucket = data.stages.find((s) => s.id === id);
          return bucket ? <StageSection key={id} bucket={bucket} data={data} actions={actions} onOpen={onOpen} /> : null;
        })}
      </>
    );
  return (
    <div className="flex min-w-0 flex-col gap-6 text-ink">
      <header className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-2">
          <h1 className="m-0 truncate text-title leading-tight font-semibold tracking-tight text-ink">Board</h1>
          {tabs}
        </div>
        {back}
      </header>
      {chips}
      {body}
    </div>
  );
}
