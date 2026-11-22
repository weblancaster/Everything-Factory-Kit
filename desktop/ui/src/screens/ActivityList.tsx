import { useState, type ReactNode } from "react";
import { EmptyState } from "@/components/ds/EmptyState";
import { Badge } from "@/components/ds/Badge";
import { Panel } from "@/components/ds/Panel";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { cn } from "@/lib/utils";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { activityPlanChip, planLabel, ACTIVITY_FILTERS, FEED_FILTERS, activityRow, filterActivity, filterFeed, groupByDay, isAutonomous, isUnseen, type ActivityFilter, type FeedFilter } from "@/inbox";
import type { Overview, OverviewActivity, OverviewRecent } from "@/overview";
import { recentStatus } from "@/time";
import { PlanChip } from "./PlanChip";

const hhmm = (at: string) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

const ROW = "flex list-none items-start gap-3 rounded-md px-2 py-1.5 hover:bg-panel";

function Chips<F extends string>({ filters, value, onChange }: { filters: readonly F[]; value: F; onChange: (f: F) => void }) {
  return (
    <Tabs value={value} onValueChange={(f) => onChange(f as F)}>
      <TabsList aria-label="Filter activity" className="flex-wrap gap-1 rounded-none bg-transparent p-0">
        {filters.map((f) => (
          <TabsTrigger key={f} value={f} className="h-7 px-3 py-0 data-[state=active]:bg-ink data-[state=active]:text-card data-[state=active]:shadow-none data-[state=inactive]:bg-panel">
            {f}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

const chip = (data: Overview, pid: string | null, onOpen?: (id: string) => void) =>
  pid ? <span className="shrink-0"><PlanChip planId={pid} label={planLabel(data, pid)} onOpen={(id) => onOpen?.(id)} /></span> : null;

function Fresh() {
  return (
    <>
      <span className="sr-only">New</span>
      <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-pill bg-human" />
    </>
  );
}

type ListProps = { data: Overview; lastVisit: string | null; now: Date; limit?: number; viewAllHref?: string; grow?: boolean; onOpenPlan?: (planId: string) => void };

/** `activity[]` feed (efk ≥ activity slice): every event kind, kind chips, Auto-releases on autonomous plans. */
function FeedList({ data, feed, lastVisit, now, limit, viewAllHref, grow, onOpenPlan }: ListProps & { feed: OverviewActivity[] }) {
  const [filter, setFilter] = useState<FeedFilter>("All");
  const unseen = feed.filter((r) => isUnseen(r, lastVisit)).length;
  const subtitle = unseen ? `${unseen} new since your last visit` : feed.length ? `Last ${feed.length} events` : undefined;
  const shown = filterFeed(feed, filter).slice(0, limit);
  return (
    <Shell title={subtitle} feedLength={feed.length} viewAllHref={viewAllHref} grow={grow}>
      <Chips filters={FEED_FILTERS} value={filter} onChange={setFilter} />
      {shown.length === 0 ? (
        <p className="m-0 text-label text-ink-2">{`No ${filter.toLowerCase()} events in this window.`}</p>
      ) : groupByDay(shown, now).map((g) => (
        <div key={g.label} className="flex flex-col gap-1">
          <p className="m-0 text-caption font-medium text-ink-2">{g.label}</p>
          <ul className="m-0 flex flex-col p-0">
            {g.rows.map((a) => {
              const row = activityRow(a);
              const fresh = isUnseen(a, lastVisit);
              const text = `${row.label} · ${a.title || a.ref}`;
              return (
                <li key={`${a.at}-${a.type}-${a.ref}`} data-activity-row className={ROW}>
                  <span className="w-11 shrink-0 pt-0.5 font-mono text-caption text-ink-2">{hhmm(a.at)}</span>
                  <StatusIcon status={row.status} label={row.label} className="mt-0.5 shrink-0" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span title={text} className={cn("truncate text-label text-ink", fresh && "font-semibold")}>{text}</span>
                    <span className="truncate font-mono text-caption text-ink-2">{row.caption}</span>
                  </span>
                  {a.kind === "plan" && isAutonomous(data, a.ref) && <Badge tone="accent" className="shrink-0">Auto-releases</Badge>}
                  {chip(data, activityPlanChip(a), onOpenPlan)}
                  {fresh && <Fresh />}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </Shell>
  );
}

function Shell({ title, feedLength, viewAllHref, grow, children }: { title?: string; feedLength: number; viewAllHref?: string; grow?: boolean; children: ReactNode }) {
  const actions = viewAllHref && feedLength > 0 ? <a href={viewAllHref} className="rounded-sm text-label text-ink-2 underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus">View all</a> : undefined;
  return (
    <Panel title="Latest activity" subtitle={title} actions={actions} className={cn(grow && "flex-1")}>
      {feedLength === 0 ? <EmptyState title="No activity yet" description="Events appear here as soon as the factory plans, builds or releases something." /> : children}
    </Panel>
  );
}

/** Latest activity: the `activity[]` feed when the payload has it, else `recent[]` (older efk). */
export function ActivityList(p: ListProps) {
  return Array.isArray(p.data.activity) ? <FeedList {...p} feed={p.data.activity} /> : <RecentList {...p} recent={p.data.recent} />;
}

/**
 * Task status changes from `recent[]`, in payload order, grouped by local day, with status filters.
 * `limit` caps the rows shown (the Inbox panel); `viewAllHref` adds the link to the full list.
 */
function RecentList({ data, recent, lastVisit, now, limit, viewAllHref, grow, onOpenPlan }: ListProps & { recent: OverviewRecent[] }) {
  const [filter, setFilter] = useState<ActivityFilter>("All");
  const unseen = recent.filter((r) => isUnseen(r, lastVisit)).length;
  const subtitle = unseen ? `${unseen} new since your last visit` : recent.length ? `Last ${recent.length} status changes` : undefined;
  const shown = filterActivity(recent, filter).slice(0, limit);
  return (
    <Shell title={subtitle} feedLength={recent.length} viewAllHref={viewAllHref} grow={grow}>
          <Chips filters={ACTIVITY_FILTERS} value={filter} onChange={setFilter} />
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
                    <li key={`${r.id}-${r.at}`} data-activity-row className={ROW}>
                      <span className="w-11 shrink-0 pt-0.5 font-mono text-caption text-ink-2">{hhmm(r.at)}</span>
                      <StatusIcon status={st.status} label={st.label} className="mt-0.5 shrink-0" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span title={r.title || r.id} className={cn("truncate text-label text-ink", fresh && "font-semibold")}>{r.title || r.id}</span>
                        <span className="truncate font-mono text-caption text-ink-2">{r.pr !== null ? `${r.id} · PR #${r.pr}` : r.id}</span>
                      </span>
                      {chip(data, r.plan_id || null, onOpenPlan)}
                      {fresh && <Fresh />}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
    </Shell>
  );
}
