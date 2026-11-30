import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { ListRow } from "@/components/ds/ListRow";
import { Panel } from "@/components/ds/Panel";
import { Input } from "@/components/ui/input";
import { normalizeError, type ActionError, type Call } from "@/actions";
import { authorLabel, packPageQueryOptions, packQueryOptions, type Pack, type PackEntry } from "@/market";
import { marketplaceHash } from "@/routes";
import { DetailTopBar } from "./detail/DetailPage";
import { PackContent } from "./PackContent";

export const MARKET_COPY = {
  title: "Marketplace",
  subtitle: "Pipelines other people shared. Read one, then use it to start a new factory: the interview asks what the pack doesn't answer, and you approve the config as usual.",
  filter: "Filter packs",
  errorTitle: "Couldn't reach the marketplace.",
  emptyTitle: "No packs yet.",
  emptyBody: "Share yours from a factory's Settings → Share as pack.",
  noMatch: (q: string) => `No pack matches “${q}”.`,
  back: "Back to Marketplace",
  packErrorTitle: "Couldn't load this pack.",
  useNote: "Using a pack starts a new factory with these goals, rules and workflows already answered. The interview asks you the rest, and nothing runs until you approve the config.",
  use: "Use this pack",
} as const;

const workflowsLabel = (n: number) => `${n} workflow${n === 1 ? "" : "s"}`;

/** Name, summary or author contains the query, case-insensitively. */
export function filterPacks(packs: PackEntry[], q: string): PackEntry[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return packs;
  return packs.filter((p) => [p.name, p.summary, authorLabel(p.author)].some((f) => f.toLowerCase().includes(needle)));
}

export type MarketplaceViewProps = {
  loading?: boolean;
  error?: ActionError | null;
  packs?: PackEntry[];
  onRetry?: () => void;
  onOpen?: (id: string) => void;
  /** The filter box's starting text (tests and the preview). */
  initialQuery?: string;
};

/** Pure Marketplace list: every state is a function of these props. */
export function MarketplaceView({ loading, error, packs, onRetry, onOpen, initialQuery = "" }: MarketplaceViewProps) {
  const [q, setQ] = useState(initialQuery);
  let body;
  if (loading || (!packs && !error)) {
    body = (
      <ul aria-busy="true" aria-label="Loading packs" className="m-0 flex flex-col gap-2 p-0">
        {Array.from({ length: 3 }, (_, i) => <li key={i} data-skeleton className="skeleton h-16 list-none rounded-lg bg-panel" />)}
      </ul>
    );
  } else if (error || !packs) {
    body = <EmptyState tone="error" title={MARKET_COPY.errorTitle} description={error?.remediation ?? error?.message} action={onRetry && <Button size="sm" onClick={onRetry}>Retry</Button>} />;
  } else if (packs.length === 0) {
    body = <EmptyState tone="empty" title={MARKET_COPY.emptyTitle} description={MARKET_COPY.emptyBody} />;
  } else {
    const shown = filterPacks(packs, q);
    body = (
      <>
        <Input aria-label={MARKET_COPY.filter} placeholder={MARKET_COPY.filter} value={q} onChange={(e) => setQ(e.target.value)} className="max-w-sm" />
        {shown.length === 0 ? (
          <p role="status" className="m-0 py-6 text-center text-label text-ink-2">{MARKET_COPY.noMatch(q.trim())}</p>
        ) : (
          <Panel>
            <ul aria-label="Packs" className="m-0 flex flex-col p-0">
              {shown.map((p) => (
                <ListRow key={p.id} title={p.name} subtitle={p.summary} onClick={onOpen ? () => onOpen(p.id) : undefined}
                  trailing={<span className="text-label whitespace-nowrap text-ink-2">{`by ${authorLabel(p.author)} · ${workflowsLabel(p.workflows)}`}</span>} />
              ))}
            </ul>
          </Panel>
        )}
      </>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-4 text-ink">
      <header className="flex min-w-0 flex-col gap-0.5">
        <h1 className="m-0 text-title font-semibold tracking-tight">{MARKET_COPY.title}</h1>
        <p className="m-0 max-w-2xl text-label text-ink-2">{MARKET_COPY.subtitle}</p>
      </header>
      {body}
    </div>
  );
}

export type PackViewProps = {
  loading?: boolean;
  error?: ActionError | null;
  entry?: PackEntry;
  pack?: Pack;
  /** Show Use this pack (desktop app, not remote mode, not the browser preview). */
  canUse?: boolean;
  onUse?: (id: string, name: string) => void;
  onBack?: () => void;
  onRetry?: () => void;
};

/** Pure pack page: the whole pack, then Use this pack. */
export function PackView({ loading, error, entry, pack, canUse, onUse, onBack, onRetry }: PackViewProps) {
  const top = <DetailTopBar backLabel={MARKET_COPY.back} onBack={onBack ?? (() => undefined)} />;
  if (loading || (!pack && !error)) {
    return (
      <div className="flex min-w-0 flex-col gap-4 text-ink">
        {top}
        <ul aria-busy="true" aria-label="Loading pack" className="m-0 flex flex-col gap-2 p-0">
          {Array.from({ length: 3 }, (_, i) => <li key={i} data-skeleton className="skeleton h-24 list-none rounded-lg bg-panel" />)}
        </ul>
      </div>
    );
  }
  if (error || !pack) {
    return (
      <div className="flex min-w-0 flex-col gap-4 text-ink">
        {top}
        <EmptyState tone="error" title={MARKET_COPY.packErrorTitle} description={error?.remediation ?? error?.message} action={onRetry && <Button size="sm" onClick={onRetry}>Retry</Button>} />
      </div>
    );
  }
  const author = entry?.author ?? pack.author;
  return (
    <div className="flex min-w-0 flex-col gap-4 text-ink">
      {top}
      <header className="flex min-w-0 items-start gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h1 className="m-0 break-words text-title leading-tight font-semibold tracking-tight">{pack.name}</h1>
          <p className="m-0 break-words text-body text-ink">{pack.summary}</p>
          {author && <p className="m-0 text-label text-ink-2">{`by ${authorLabel(author)}`}</p>}
        </div>
        {canUse && onUse && <Button variant="primary" onClick={() => onUse(entry?.id ?? pack.id, pack.name)}>{MARKET_COPY.use}</Button>}
      </header>
      <PackContent pack={pack} />
      <p className="m-0 text-label text-ink-2">{MARKET_COPY.useNote}</p>
    </div>
  );
}

/** Loading until the first answer; a retry after an error shows the skeleton again. */
const isLoading = (q: { isPending: boolean; isError: boolean; isFetching: boolean }) => q.isPending || (q.isError && q.isFetching);

/** `#marketplace`: one `pack list` query. */
export function LiveMarketplaceList({ call }: { call: Call }) {
  const q = useQuery(packQueryOptions(call));
  return (
    <MarketplaceView loading={isLoading(q)} error={q.isError ? normalizeError(q.error) : null} packs={q.data} onRetry={() => void q.refetch()}
      onOpen={(id) => { window.location.hash = marketplaceHash(id); }} />
  );
}

/** `#marketplace/<id>`: one `pack show` query. */
export function LivePackPage({ id, call, canUse, onUse }: { id: string; call: Call; canUse: boolean; onUse: (id: string, name: string) => void }) {
  const q = useQuery(packPageQueryOptions(call, id));
  return (
    <PackView loading={isLoading(q)} error={q.isError ? normalizeError(q.error) : null} entry={q.data?.entry} pack={q.data?.pack} canUse={canUse} onUse={onUse}
      onBack={() => { window.location.hash = marketplaceHash(); }} onRetry={() => void q.refetch()} />
  );
}

/** Two wrappers so each route runs exactly one query (hooks cannot be conditional inside one component). */
export function LiveMarketplace({ pack, call, canUse, onUse }: { pack: string | null; call: Call; canUse: boolean; onUse: (id: string, name: string) => void }) {
  return pack === null ? <LiveMarketplaceList call={call} /> : <LivePackPage key={pack} id={pack} call={call} canUse={canUse} onUse={onUse} />;
}
