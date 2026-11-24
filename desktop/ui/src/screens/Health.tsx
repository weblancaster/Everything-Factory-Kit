import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { MetricChart } from "@/components/ds/MetricChart";
import { Panel } from "@/components/ds/Panel";
import { EFK_UPDATE_COPY, UpdateEfkButton } from "@/efkUpdate";
import type { Call } from "@/actions";
import { LiveDiagnostics } from "./Diagnostics";
import type { Overview, OverviewCostWindow, OverviewError } from "@/overview";
import { minutesDelta, minutesPerTask, minutesSeries } from "./overviewLayout";

export const REMEDIATION: Record<string, string> = {
  NOT_INSTALLED: EFK_UPDATE_COPY.notInstalled,
  NOT_A_FACTORY: "Run `efk interview start` in the project folder, then `efk init`, or pick another factory.",
  FACTORY_UNKNOWN: "Pick a factory from the list, or register one with `efk factories add`.",
  FACTORY_INVALID: "The factory folder is missing or invalid. Re-register it.",
};

/** The metric cards plus the spend card, values and deltas straight from `metrics` (I-1). */
export function Metrics({ data, loading }: { data?: Overview; loading?: boolean }) {
  const m = data?.metrics;
  const none: (number | null)[] = [];
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
      <MetricChart label="In flight" tone="running" unit="tasks" loading={loading} value={m?.in_flight ?? null} series={m?.series.in_flight ?? none} delta={m?.deltas.in_flight ?? null} />
      <MetricChart label="Released (7d)" tone="ok" loading={loading} value={m?.released_window ?? null} series={m?.series.released ?? none} delta={m?.deltas.released ?? null} />
      <MetricChart label="Pass rate" tone="accent-2" unit="%" deltaUnit=" pt" fractionDigits={1} loading={loading} value={m?.pass_rate ?? null} series={m?.series.pass_rate ?? none} delta={m?.deltas.pass_rate ?? null} />
      <MetricChart label="Time per task" tone="accent" unit="min / task" deltaUnit=" min" loading={loading} value={minutesPerTask(m?.throughput_per_hour)} series={m ? minutesSeries(m.series.throughput) : none} delta={m ? minutesDelta(m.throughput_per_hour, m.deltas.throughput) : null} />
      <SpendCard data={data} loading={loading} />
    </div>
  );
}

const usd = (v: number, dp: number) => `$${v.toFixed(dp)}`;

/** Caption lines of the spend card (copy per plan design notes). */
export function spendCaption(week: OverviewCostWindow): string {
  const tables = week.price_tables.length === 0 ? "no priced runs yet" : `price table ${week.price_tables.join(", ")}`;
  let out = `Estimated from token counts · ${tables}`;
  if (week.unpriced_runs > 0) out += ` · ${week.unpriced_runs} runs without a price (7 days)`;
  if (week.usage_runs < week.total_runs) out += ` · usage for ${week.usage_runs}/${week.total_runs} runs`;
  return out;
}

/** "Spend (est.)": today and 7-day estimated cost; null is "—", never $0.00. */
export function SpendCard({ data, loading }: { data?: Overview; loading?: boolean }) {
  const c = data?.cost;
  const shell = "flex min-w-0 flex-col gap-2 rounded-lg bg-card p-4 shadow-1";
  if (loading) {
    return (
      <div data-metric-chart="Spend (est.)" aria-busy="true" className={shell}>
        <span className="truncate text-label text-ink-2">Spend (est.)</span>
        <span data-skeleton className="skeleton block h-8 w-24 rounded-sm bg-panel" />
      </div>
    );
  }
  return (
    <div data-metric-chart="Spend (est.)" className={shell}>
      <span className="truncate text-label text-ink-2">Spend (est.)</span>
      {c && c.today.usd !== null ? (
        <span data-value className="text-title leading-tight font-semibold tracking-tight text-ink tabular-nums">{usd(c.today.usd, 2)}<span className="text-body font-medium text-ink-2"> today</span></span>
      ) : (
        <span data-value aria-label="Spend today: no data" className="text-title leading-tight font-semibold text-ink-2">—</span>
      )}
      <span className="text-label text-ink-2 tabular-nums">{c && c.week.usd !== null ? `${usd(c.week.usd, 2)} last 7 days` : "No priced usage in the last 7 days"}</span>
      {c && <span data-spend-caption className="text-caption text-ink-2">{spendCaption(c.week)}</span>}
    </div>
  );
}

/** Health view (pure): the metric cards that used to sit on the Overview. */
export function HealthView({ data, error, loading, stale, staleMinutes, onRetry, call, factory }: { data?: Overview; stale?: boolean; staleMinutes?: number; error?: OverviewError | null; loading?: boolean; onRetry?: () => void; call?: Call; factory?: string }) {
  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h1 className="m-0 text-title font-semibold leading-tight tracking-tight text-ink">Health</h1>
          <p className="m-0 text-label text-ink-2">Throughput and quality over the last 7 days</p>
        </div>
        {stale && <Badge tone="warn" dot>{staleMinutes ? `Stale · updated ${staleMinutes} min ago` : "Stale · updated just now"}</Badge>}
      </header>
      {!data && error ? (
        <Panel title="Health">
          <EmptyState tone="error" title={`Couldn't read the factory. ${error.code}`} description={error.remediation ?? REMEDIATION[error.code] ?? error.message}
            action={<div className="flex gap-2">{error.code === "NOT_INSTALLED" && <UpdateEfkButton call={call} onDone={onRetry} />}{onRetry && <Button size="sm" onClick={onRetry}>Retry</Button>}</div>} />
        </Panel>
      ) : (
        <Metrics data={data} loading={loading && !data} />
      )}
      {call && factory && <LiveDiagnostics call={call} factory={factory} />}
    </>
  );
}
