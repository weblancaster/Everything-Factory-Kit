import { Plus } from "lucide-react";
import { Button } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { FactoryRow } from "@/components/ds/FactoryRow";
import { Panel } from "@/components/ds/Panel";
import type { FactoryRowModel } from "@/factories";
import type { OverviewError } from "@/overview";

export const COPY = {
  title: "All factories",
  registered: (n: number) => `${n} registered`,
  emptyTitle: "No factories yet",
  emptyBody: "Open a repo in a terminal and run `efk interview start`, then `efk init` and `efk daemon install` to register it here.",
  errorTitle: (code: string) => `Couldn't read the factory list. ${code}`,
  notice: "That factory isn't registered any more.",
} as const;

export type FactoriesViewProps = {
  rows?: FactoryRowModel[];
  error?: OverviewError | null;
  loading?: boolean;
  notice?: boolean;
  onOpen?: (id: string) => void;
  onRetry?: () => void;
  /** Opens the New factory sheet; the header shows the button only when given. */
  onNewFactory?: () => void;
  /** Remote mode: New factory shows disabled and this line explains why (set only when onNewFactory is not). */
  newFactoryNote?: string;
};

/** Pure All-factories view: every state is a function of these props. */
export function FactoriesView({ rows, error, loading, notice, onOpen, onRetry, onNewFactory, newFactoryNote }: FactoriesViewProps) {
  let body;
  if (!rows && error)
    body = <EmptyState tone="error" title={COPY.errorTitle(error.code)} description={error.remediation ?? error.message} action={onRetry && <Button size="sm" onClick={onRetry}>Retry</Button>} />;
  else if (!rows || loading)
    body = (
      <ul aria-busy="true" aria-label="Loading factories" className="m-0 flex flex-col gap-2 p-0">
        {Array.from({ length: 3 }, (_, i) => <li key={i} data-skeleton className="skeleton h-16 list-none rounded-lg bg-panel" />)}
      </ul>
    );
  else if (rows.length === 0) body = <EmptyState title={COPY.emptyTitle} description={COPY.emptyBody} />;
  else
    body = (
      <ul aria-label="Factories" className="m-0 flex flex-col gap-2 p-0">
        {rows.map((r) => <FactoryRow key={r.id} {...r} onOpen={onOpen ? () => onOpen(r.id) : undefined} />)}
      </ul>
    );
  return (
    <div className="flex min-w-0 flex-col gap-6 text-ink">
      <header className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h1 className="m-0 truncate text-title leading-tight font-semibold tracking-tight text-ink">{COPY.title}</h1>
          {rows && <p className="m-0 text-label text-ink-2">{COPY.registered(rows.length)}</p>}
        </div>
        {onNewFactory ? (
          <Button variant="primary" size="md" onClick={onNewFactory}>
            <Plus aria-hidden="true" className="stroke-icon" />
            New factory
          </Button>
        ) : newFactoryNote ? (
          <Button variant="primary" size="md" disabled>
            <Plus aria-hidden="true" className="stroke-icon" />
            New factory
          </Button>
        ) : null}
      </header>
      {!onNewFactory && newFactoryNote && <p className="m-0 text-label text-ink-2">{newFactoryNote}</p>}
      {notice && <p role="status" className="m-0 rounded-lg bg-warn-fill px-4 py-2 text-label text-warn-ink">{COPY.notice}</p>}
      <Panel title="Factories" subtitle="In flight, waiting on you and released in the last 7 days">{body}</Panel>
    </div>
  );
}
