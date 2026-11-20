import type { ReactNode } from "react";
import { ArrowLeft, FileText } from "lucide-react";
import { Button } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { ListRow } from "@/components/ds/ListRow";
import { Panel } from "@/components/ds/Panel";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { type Overview, type OverviewError, type StageId } from "@/overview";
import { stageQuery, stagesOf } from "@/routes";
import { TaskRowControls } from "./TaskActions";
import type { ActionsCtx } from "./NeedsYouActions";
import { STAGE_META, ago, fmtCount, recentStatus } from "./Overview";

export const boardHash = (stages: StageId | readonly StageId[]) => `#board${stageQuery(stages)}`;

/** Stage ids from `#board?stage=a,b` (or legacy `stage=a`); empty means all stages. */
export const stagesFromHash = (hash: string): StageId[] => stagesOf(hash.slice(hash.indexOf("?") + 1 || hash.length));

/** The one selected stage, or null when none or several are selected. */
export function stageFromHash(hash: string): StageId | null {
  const s = stagesFromHash(hash);
  return s.length === 1 ? s[0] : null;
}

export type BoardViewProps = {
  stage: StageId | null;
  data?: Overview;
  error?: OverviewError | null;
  loading?: boolean;
  /** "Back to overview" button; omitted inside the sidebar shell. */
  onBack?: () => void;
  /** Header navigation: "All factories" link + factory switcher. */
  nav?: ReactNode;
  /** Overview / Board / Routines tab strip, under the title. */
  tabs?: ReactNode;
  /** Task actions and the read-only drawer; absent in the browser preview. */
  actions?: ActionsCtx;
};

/**
 * Board filtered to one stage. Items come straight from the overview payload's
 * stage bucket (Go `internal/overview` classifies; nothing is re-derived here).
 */
export function BoardView({ stage, data, error, loading, onBack, nav, tabs, actions }: BoardViewProps) {
  const bucket = stage && data ? data.stages.find((s) => s.id === stage) : undefined;
  const meta = stage ? STAGE_META[stage] : null;
  const back = onBack && (
    <Button size="sm" onClick={onBack}>
      <ArrowLeft aria-hidden="true" className="stroke-icon size-4" />
      Back to overview
    </Button>
  );
  let body;
  if (!meta) body = <EmptyState title="Unknown stage" description="Pick a stage from the overview." />;
  else if (!data && error) body = <EmptyState tone="error" title={`Couldn't read the factory. ${error.code}`} description={error.remediation ?? error.message} />;
  else if (!bucket)
    body = (
      <ul aria-busy="true" className="m-0 flex flex-col gap-2 p-0">
        {Array.from({ length: 6 }, (_, i) => <li key={i} data-skeleton className="skeleton h-12 list-none rounded-md bg-panel" />)}
      </ul>
    );
  else if (bucket.count === 0) body = <EmptyState title="Nothing in this stage" description={meta.sub} />;
  else
    body = (
      <>
        <ul data-board-items className="m-0 p-0">
          {bucket.items.map((it) => {
            const st = recentStatus(it.status);
            const kind = it.kind === "task" ? it.id : it.kind;
            const when = ago(it.since, data!.generated_at);
            return (
              <ListRow
                key={it.id}
                title={it.title || it.id}
                subtitle={when ? `${kind} · ${when}` : kind}
                media={<FileText aria-hidden="true" className="stroke-icon size-4" />}
                trailing={
                  it.kind === "task" ? (
                    <>
                      {actions && <TaskRowControls ctx={actions} taskId={it.id} status={it.status} />}
                      <StatusIcon status={st.status} label={st.label} />
                    </>
                  ) : undefined
                }
              />
            );
          })}
        </ul>
        {bucket.count > bucket.items.length && <p className="m-0 text-caption text-ink-2">{`Showing ${bucket.items.length} of ${fmtCount(bucket.count)}`}</p>}
      </>
    );
  return (
    <div className="flex min-w-0 flex-col gap-6 text-ink">
      {nav}
      <header className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-2">
          <h1 className="m-0 truncate text-title leading-tight font-semibold tracking-tight text-ink">Board</h1>
          {tabs}
        </div>
        {back}
      </header>
      <Panel title={meta ? meta.label : "Board"} subtitle={meta ? (bucket ? `${meta.sub} · ${fmtCount(bucket.count)} items` : meta.sub) : undefined}>
        {body}
      </Panel>
    </div>
  );
}
