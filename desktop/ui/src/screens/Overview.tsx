import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronRight, CircleAlert, FileText, Hand, RotateCcw, Ban, CircleSlash } from "lucide-react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { ListRow } from "@/components/ds/ListRow";
import { MetricChart } from "@/components/ds/MetricChart";
import { Panel } from "@/components/ds/Panel";
import type { StageTone } from "@/components/ds/StageRow";
import { Spinner } from "@/components/ds/Spinner";
import { isRunning } from "@/components/ds/StageRow";
import { cn } from "@/lib/utils";
import { drawerSnapshot, keepSelection, nextTab, stageItems, type DrawerSnapshot } from "./overviewLayout";
import { StatusIcon } from "@/components/ds/StatusIcon";
import type { Status } from "@/components/ds/status";
import { ItemActions, type ActionsCtx } from "./NeedsYouActions";
import { TaskDrawer } from "./TaskActions";
import type { OffPathId, Overview, OverviewError, OverviewItem, StageId } from "@/overview";

export const STAGE_META: Record<StageId, { label: string; sub: string; tone: StageTone }> = {
  planning: { label: "Planning", sub: "draft, in review", tone: "muted" },
  queued: { label: "Queued", sub: "approved, waiting", tone: "default" },
  building: { label: "Building", sub: "worker claimed", tone: "running" },
  verifying: { label: "Verifying", sub: "gates running", tone: "running" },
  passed: { label: "Passed", sub: "awaiting release", tone: "default" },
  released: { label: "Released (7d)", sub: "merged in the last 7 days", tone: "ok" },
};

export const OFF_META: Record<OffPathId, { label: string; Icon: typeof Hand }> = {
  needs_you: { label: "Needs you", Icon: Hand },
  retrying: { label: "Retrying", Icon: RotateCcw },
  blocked: { label: "Blocked", Icon: CircleSlash },
  cancelled: { label: "Cancelled (7d)", Icon: Ban },
};

/** Board status → shared status vocabulary (never colour-only: the icon carries an sr-only label). */
export function recentStatus(status: string): { status: Status; label: string } {
  switch (status) {
    case "released": return { status: "ok", label: "Released" };
    case "verified_pass": return { status: "ok", label: "Passed" };
    case "claimed": return { status: "running", label: "Building" };
    case "submitted": return { status: "running", label: "Verifying" };
    case "verified_fail": return { status: "warn", label: "Retrying" };
    case "blocked_human": return { status: "human", label: "Needs you" };
    case "blocked": return { status: "bad", label: "Blocked" };
    case "cancelled": return { status: "pending", label: "Cancelled" };
    default: return { status: "pending", label: "Queued" };
  }
}

/** "4 min ago" relative to the payload's generated_at (deterministic in tests). */
export function ago(at: string | null, now: string): string {
  if (!at) return "";
  const s = Math.max(0, (Date.parse(now) - Date.parse(at)) / 1000);
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

const count = new Intl.NumberFormat("en-US");
export const fmtCount = (n: number) => count.format(n);

const SHORT_LABEL: Record<StageId, string> = { planning: "Plan", queued: "Queued", building: "Build", verifying: "Verify", passed: "Passed", released: "Released" };
const items = (n: number) => `${fmtCount(n)} ${n === 1 ? "item" : "items"}`;

const REMEDIATION: Record<string, string> = {
  NOT_INSTALLED: "Install the efk CLI (`efk install`), then retry.",
  NOT_A_FACTORY: "Run `efk init` in the project folder, or pick another factory.",
  FACTORY_UNKNOWN: "Pick a factory from the list, or register one with `efk factories add`.",
  FACTORY_INVALID: "The factory folder is missing or invalid. Re-register it.",
};

export type OverviewViewProps = {
  /** Wires Needs you row actions; omitted in static previews and tests. */
  actions?: ActionsCtx;
  factoryName?: string;
  data?: Overview;
  error?: OverviewError | null;
  loading?: boolean;
  stale?: boolean;
  /** Minutes since the last successful poll (stale badge). */
  staleMinutes?: number;
  onRetry?: () => void;
  onInstallDaemon?: () => void;
  /** Live daemon / killswitch / max-workers panel; replaces the static daemon panel when given. */
  controls?: ReactNode;
  /** P2c hook point: stage row → filtered board. Rows are static until provided. */
  onSelectStage?: (id: StageId) => void;
  /** Initial/forced selected stage (tests and previews); the user's pick otherwise. */
  selected?: StageId;
  /** Header navigation: "All factories" link + factory switcher. */
  nav?: ReactNode;
};

function Header({ factoryName, data, stale, staleMinutes, nav }: Pick<OverviewViewProps, "factoryName" | "data" | "stale" | "staleMinutes" | "nav">) {
  return (
    <>
    {nav}
    <header className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-col">
        <h1 className="m-0 truncate text-title leading-tight font-semibold tracking-tight text-ink">Overview</h1>
        {factoryName && <p title={factoryName} className="m-0 truncate text-label text-ink-2">{factoryName}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {stale && <Badge tone="warn" dot>{staleMinutes ? `Stale · updated ${staleMinutes} min ago` : "Stale · updated just now"}</Badge>}
        {data && (data.daemon.installed ? <Badge tone="ok" dot>Daemon installed</Badge> : <Badge tone="warn" dot>Not installed</Badge>)}
      </div>
    </header>
    </>
  );
}

function Metrics({ data, loading }: { data?: Overview; loading?: boolean }) {
  const m = data?.metrics;
  const none: (number | null)[] = [];
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <MetricChart label="In flight" tone="running" unit="tasks" loading={loading} value={m?.in_flight ?? null} series={m?.series.in_flight ?? none} delta={m?.deltas.in_flight ?? null} />
      <MetricChart label="Released (7d)" tone="ok" loading={loading} value={m?.released_window ?? null} series={m?.series.released ?? none} delta={m?.deltas.released ?? null} />
      <MetricChart label="Pass rate" tone="accent-2" unit="%" deltaUnit=" pt" fractionDigits={1} loading={loading} value={m?.pass_rate ?? null} series={m?.series.pass_rate ?? none} delta={m?.deltas.pass_rate ?? null} />
      <MetricChart label="Throughput" tone="accent" unit="/h" fractionDigits={1} loading={loading} value={m?.throughput_per_hour ?? null} series={m?.series.throughput ?? none} delta={m?.deltas.throughput ?? null} />
    </div>
  );
}

function OffPath({ data }: { data: Overview }) {
  return (
    <ul aria-label="Off the main path" className="m-0 flex list-none flex-wrap gap-2 p-0">
      {data.off_path.filter((b) => b.id !== "needs_you").map((b) => {
        const { label, Icon } = OFF_META[b.id];
        return (
          <li key={b.id} data-off-path={b.id} aria-label={`${label}, ${fmtCount(b.count)} items`} className="inline-flex items-center gap-1.5 rounded-pill border border-line bg-card px-3 py-1 text-label text-ink">
            <Icon aria-hidden="true" className="stroke-icon size-3.5 text-ink-2" />
            <span>{label}</span>
            <span className="font-semibold tabular-nums">{fmtCount(b.count)}</span>
          </li>
        );
      })}
    </ul>
  );
}

function Pipeline({ data, loading, onSelectStage, selected }: { data?: Overview; loading?: boolean; onSelectStage?: (id: StageId) => void; selected?: StageId }) {
  const [picked, setPicked] = useState<StageId | null>(null);
  const empty = data && data.stages.every((s) => s.count === 0) && data.off_path.every((b) => b.count === 0);
  const current = data ? keepSelection(selected ?? picked, data.stages) : null;
  const stage = data?.stages.find((s) => s.id === current);
  const select = (id: StageId, focus = false) => {
    setPicked(id);
    if (focus) document.getElementById(`stage-tab-${id}`)?.focus();
  };
  const onKey = (e: KeyboardEvent, i: number) => {
    if (!data) return;
    const n = nextTab(i, e.key, data.stages.length);
    if (n === i && !["Home", "End", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    select(data.stages[n].id, true);
  };
  return (
    <Panel surface="panel" title="Pipeline" subtitle="Every plan and task, from planning to released">
      {empty && <p data-empty-caption className="m-0 text-label text-ink-2">Nothing in the pipeline yet. Approve a plan to start.</p>}
      {loading ? (
        <ol aria-label="Pipeline stages" aria-busy="true" className="m-0 flex list-none flex-col gap-2 p-0">
          {Array.from({ length: 6 }, (_, i) => <li key={i} data-skeleton className="skeleton h-16 rounded-lg bg-panel" />)}
        </ol>
      ) : data && stage ? (
        <>
          <div role="tablist" aria-label="Pipeline stages" className="flex gap-0.5 rounded-pill bg-panel p-1">
            {data.stages.map((s, i) => {
              const on = s.id === current;
              const meta = STAGE_META[s.id];
              return (
                <button
                  key={s.id}
                  type="button"
                  role="tab"
                  id={`stage-tab-${s.id}`}
                  data-stage={s.id}
                  aria-selected={on}
                  aria-controls="stage-panel"
                  aria-label={`${meta.label}, ${items(s.count)}`}
                  tabIndex={on ? 0 : -1}
                  onClick={() => select(s.id)}
                  onKeyDown={(e) => onKey(e, i)}
                  className={cn("flex min-w-0 flex-auto flex-col items-center rounded-pill px-1 py-1.5 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-focus", on ? "bg-card shadow-sm" : "hover:bg-canvas")}
                >
                  <span data-count className="text-body leading-tight font-semibold text-ink tabular-nums">{fmtCount(s.count)}</span>
                  <span className="max-w-full truncate text-caption tracking-tight whitespace-nowrap text-ink-2">{SHORT_LABEL[s.id]}</span>
                </button>
              );
            })}
          </div>
          <StagePanel data={data} stage={stage} onSelectStage={onSelectStage} />
        </>
      ) : null}
      {data && <OffPath data={data} />}
    </Panel>
  );
}

function StagePanel({ data, stage, onSelectStage }: { data: Overview; stage: Overview["stages"][number]; onSelectStage?: (id: StageId) => void }) {
  const meta = STAGE_META[stage.id];
  const { shown, more } = stageItems(stage);
  return (
    <div role="tabpanel" id="stage-panel" aria-labelledby={`stage-tab-${stage.id}`} className="flex min-w-0 flex-col gap-2">
      <p className="m-0 text-label text-ink-2">{`${meta.label} · ${items(stage.count)}`}</p>
      {shown.length === 0 ? (
        <p className="m-0 text-body text-ink-2">{`Nothing in ${meta.label}.`}</p>
      ) : (
        <ul className="m-0 p-0">
          {shown.map((it) => {
            const when = ago(it.since, data.generated_at);
            const id = it.kind === "task" ? it.id : it.kind;
            return (
              <ListRow
                key={it.id}
                title={it.title || it.id}
                subtitle={when ? `${id} · ${when}` : id}
                media={isRunning(it.status) ? <Spinner size="sm" decorative /> : <FileText aria-hidden="true" className="stroke-icon size-4" />}
              />
            );
          })}
        </ul>
      )}
      {more > 0 && (
        <p className="m-0 flex flex-wrap items-center gap-1 text-caption text-ink-2">
          {`Showing ${shown.length} of ${fmtCount(stage.count)} · `}
          <button type="button" onClick={onSelectStage ? () => onSelectStage(stage.id) : undefined} className="rounded-sm text-caption font-medium text-ink underline focus-visible:outline-2 focus-visible:outline-focus">Open board</button>
        </p>
      )}
    </div>
  );
}

function needsYouSub(it: OverviewItem, now: string): string {
  const kind = it.kind === "task" ? it.id : it.kind;
  const when = ago(it.since, now);
  return when ? `${kind} · ${when}` : kind;
}

function NeedsYou({ data, actions }: { data: Overview; actions?: ActionsCtx }) {
  const b = data.off_path.find((x) => x.id === "needs_you");
  if (!b) return null;
  return (
    <Panel title="Needs you" subtitle={b.count ? "Waiting on a human decision" : "Nothing is waiting on you"} badge={<Badge tone={b.count ? "human" : "neutral"}>{fmtCount(b.count)}</Badge>}>
      {b.items.length > 0 && (
        <ul className="m-0 p-0">
          {b.items.map((it) => (
            <ListRow key={it.id} title={it.title || it.id} subtitle={needsYouSub(it, data.generated_at)} media={<CircleAlert aria-hidden="true" className="stroke-icon size-4 text-human-ink" />} trailing={actions && <ItemActions ctx={actions} item={it} />} />
          ))}
        </ul>
      )}
      {b.count > b.items.length && <p className="m-0 text-caption text-ink-2">{`Showing ${b.items.length} of ${fmtCount(b.count)}`}</p>}
    </Panel>
  );
}

function Recent({ data, loading, actions }: { data?: Overview; loading?: boolean; actions?: ActionsCtx }) {
  const recent = data?.recent.slice(0, 10) ?? [];
  const [open, setOpen] = useState<DrawerSnapshot | null>(null);
  const closing = useRef<string | null>(null);
  const close = () => { closing.current = open?.id ?? null; setOpen(null); };
  useEffect(() => {
    const id = closing.current;
    if (open || !id) return;
    closing.current = null;
    const row = document.getElementById(`recent-row-${id}`);
    if (row) { row.focus(); return; }
    const h = document.querySelector<HTMLElement>('section[aria-label="Recent tasks"] h2');
    if (h) { h.tabIndex = -1; h.focus(); }
  }, [open]);
  return (
    <Panel title="Recent tasks" subtitle={recent.length ? `Last ${recent.length} status changes · click a task for details` : undefined}>
      <Metrics data={data} loading={loading} />
      {loading ? (
        <ul aria-busy="true" className="m-0 flex flex-col gap-2 p-0">
          {Array.from({ length: 10 }, (_, i) => <li key={i} data-skeleton className="skeleton h-12 list-none rounded-md bg-panel" />)}
        </ul>
      ) : recent.length === 0 ? (
        <EmptyState title="No tasks yet" description="Tasks appear here once the factory runs a plan." />
      ) : (
        <ul className="m-0 p-0">
          {recent.map((t) => {
            const st = recentStatus(t.status);
            const when = ago(t.at, data!.generated_at);
            return (
              <li key={t.id} className="list-none border-b border-line last:border-b-0">
                <button
                  type="button"
                  id={`recent-row-${t.id}`}
                  data-recent-row
                  onClick={() => setOpen(drawerSnapshot(t))}
                  className="flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-md border-0 bg-transparent py-3 text-left text-ink hover:bg-panel focus-visible:outline-2 focus-visible:outline-focus"
                >
                  <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-md bg-panel text-ink">
                    {t.pr !== null ? <span className="text-caption font-semibold tabular-nums">{`#${t.pr}`}</span> : <FileText aria-hidden="true" className="stroke-icon size-4" />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span title={t.title || t.id} className="truncate text-body font-medium text-ink">{t.title || t.id}</span>
                    <span className="truncate text-label text-ink-2">{when ? `${t.id} · ${st.label} · ${when}` : `${t.id} · ${st.label}`}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <StatusIcon status={st.status} label={st.label} />
                    <ChevronRight aria-hidden="true" className="stroke-icon size-4 text-ink-2" />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {open && actions && <TaskDrawer ctx={actions} taskId={open.id} status={open.status} snapshot={open} onClose={close} />}
    </Panel>
  );
}

/** Pure Overview view: every state is a function of these props. */
export function OverviewView(p: OverviewViewProps) {
  const { data, error, loading, onRetry } = p;
  const failed = !data && !!error;
  return (
    <main className="flex min-h-screen min-w-0 flex-col gap-6 bg-canvas p-6 text-ink">
      <Header factoryName={p.factoryName} data={data} stale={p.stale} staleMinutes={p.staleMinutes} nav={p.nav} />
      {failed ? (
        <Panel title="Pipeline">
          <EmptyState
            tone="error"
            title={`Couldn't read the factory. ${error.code}`}
            description={error.remediation ?? REMEDIATION[error.code] ?? error.message}
            action={onRetry && <Button size="sm" onClick={onRetry}>Retry</Button>}
          />
        </Panel>
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-overview">
          <div className="flex min-w-0 flex-col gap-6">
            <Recent data={data} loading={loading && !data} actions={p.actions} />
          </div>
          <div className="flex min-w-0 flex-col gap-6">
            {data && p.controls}
            {data && !p.controls && !data.daemon.installed && (
              <Panel title="Daemon" badge={<Badge tone="warn" dot>Not installed</Badge>}>
                <p className="m-0 text-body text-ink-2">The daemon is not installed for this factory.</p>
                {p.onInstallDaemon && <div><Button size="sm" variant="primary" onClick={p.onInstallDaemon}>Install daemon</Button></div>}
              </Panel>
            )}
            {data && <NeedsYou data={data} actions={p.actions} />}
            <Pipeline data={data} loading={loading && !data} onSelectStage={p.onSelectStage} selected={p.selected} />
          </div>
        </div>
      )}
    </main>
  );
}
