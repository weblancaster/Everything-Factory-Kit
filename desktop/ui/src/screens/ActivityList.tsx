import { useState } from "react";
import { EmptyState } from "@/components/ds/EmptyState";
import { Panel } from "@/components/ds/Panel";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { cn } from "@/lib/utils";
import { ACTIVITY_FILTERS, filterActivity, groupByDay, isUnseen, type ActivityFilter } from "@/inbox";
import type { OverviewRecent } from "@/overview";
import { recentStatus } from "@/time";

const hhmm = (at: string) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/**
 * Task status changes from `recent[]`, in payload order, grouped by local day, with status filters.
 * `limit` caps the rows shown (the Inbox panel); `viewAllHref` adds the link to the full list.
 */
export function ActivityList({ recent, lastVisit, now, limit, viewAllHref, grow }: {
  recent: OverviewRecent[];
  lastVisit: string | null;
  now: Date;
  limit?: number;
  viewAllHref?: string;
  grow?: boolean;
}) {
  const [filter, setFilter] = useState<ActivityFilter>("All");
  const unseen = recent.filter((r) => isUnseen(r, lastVisit)).length;
  const subtitle = unseen ? `${unseen} new since your last visit` : recent.length ? `Last ${recent.length} status changes` : undefined;
  const shown = filterActivity(recent, filter).slice(0, limit);
  const actions = viewAllHref && recent.length > 0 ? <a href={viewAllHref} className="rounded-sm text-label text-ink-2 underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus">View all</a> : undefined;
  return (
    <Panel title="Latest activity" subtitle={subtitle} actions={actions} className={cn(grow && "flex-1")}>
      {recent.length === 0 ? (
        <EmptyState title="No activity yet" description="Events appear here as soon as the factory plans, builds or releases something." />
      ) : (
        <>
          <div role="tablist" aria-label="Filter activity" className="flex flex-wrap gap-1">
            {ACTIVITY_FILTERS.map((f) => (
              <button key={f} type="button" role="tab" aria-selected={filter === f} onClick={() => setFilter(f)}
                className={cn("h-7 cursor-pointer rounded-pill border-0 px-3 text-label focus-visible:outline-2 focus-visible:outline-focus", filter === f ? "bg-ink text-card" : "bg-panel text-ink-2 hover:text-ink")}>
                {f}
              </button>
            ))}
          </div>
          {shown.length === 0 ? (
            <p className="m-0 text-label text-ink-2">{`No ${filter.toLowerCase()} changes in this window.`}</p>
          ) : groupByDay(shown, now).map((g) => (
            <div key={g.label} className="flex flex-col gap-1">
              <p className="m-0 text-caption font-medium text-ink-2">{g.label}</p>
              <ul className="m-0 flex flex-col p-0">
                {g.rows.map((r) => {
                  const st = recentStatus(r.status);
                  const fresh = isUnseen(r, lastVisit);
                  return (
                    <li key={`${r.id}-${r.at}`} data-activity-row className="flex list-none items-start gap-3 rounded-md px-2 py-1.5 hover:bg-panel">
                      <span className="w-11 shrink-0 pt-0.5 font-mono text-caption text-ink-2">{hhmm(r.at)}</span>
                      <StatusIcon status={st.status} label={st.label} className="mt-0.5 shrink-0" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span title={r.title || r.id} className={cn("truncate text-label text-ink", fresh && "font-semibold")}>{r.title || r.id}</span>
                        <span className="truncate font-mono text-caption text-ink-2">{r.pr !== null ? `${r.id} · PR #${r.pr}` : r.id}</span>
                      </span>
                      {fresh && (
                        <>
                          <span className="sr-only">New</span>
                          <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-pill bg-human" />
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </>
      )}
    </Panel>
  );
}
