import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronRight, CircleAlert, FileText } from "lucide-react";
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
import { drawerSnapshot, keepSelection, minutesDelta, minutesPerTask, minutesSeries, nextTab, stageItems, type DrawerSnapshot } from "./overviewLayout";
import { StatusIcon } from "@/components/ds/StatusIcon";
import type { Status } from "@/components/ds/status";
import { ItemActions, type ActionsCtx } from "./NeedsYouActions";
import { ItemDrawer, TaskDrawer } from "./TaskActions";
import type { Overview, OverviewError, OverviewItem, StageId } from "@/overview";

export const STAGE_META: Record<StageId, { label: string; sub: string; tone: StageTone }> = {
  planning: { label: "Planning", sub: "draft, in review", tone: "muted" },
  queued: { label: "Queued", sub: "approved, waiting", tone: "default" },
  building: { label: "Building", sub: "worker claimed", tone: "running" },
  verifying: { label: "Verifying", sub: "gates running", tone: "running" },
  passed: { label: "Passed", sub: "awaiting release", tone: "default" },
  released: { label: "Released (7d)", sub: "merged in the last 7 days", tone: "ok" },
};

/** Card lists show every item the payload carries and scroll inside the card. */
export const SCROLL_LIST = "m-0 max-h-96 overflow-y-auto overscroll-contain p-0 pr-1";

/** Opened-item state shared by the clickable lists; focus returns to the row on close. */
function useItemDrawer(prefix: string) {
  const [open, setOpen] = useState<OverviewItem | null>(null);
  const last = useRef<string | null>(null);
  useEffect(() => {
    const id = last.current;
    if (open || !id) return;
    last.current = null;
    document.getElementById(`${prefix}-${id}`)?.focus();
  }, [open, prefix]);
  return { open, setOpen, close: () => { last.current = open?.id ?? null; setOpen(null); } };
}

const TAB_TONE: Record<StageTone, string> = { default: "bg-panel", muted: "bg-canvas", running: "bg-running-fill", ok: "bg-ok-fill" };
const TAB_INK: Record<StageTone, string> = { default: "text-ink", muted: "text-ink", running: "text-running-ink", ok: "text-ok-ink" };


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
  /** Daemon status button (opens the controls popover); replaces the static daemon badge when given. */
  controls?: ReactNode;
  /** P2c hook point: stage row → filtered board. Rows are static until provided. */
  onSelectStage?: (id: StageId) => void;
  /** Initial/forced selected stage (tests and previews); the user's pick otherwise. */
  selected?: StageId;
  /** Header navigation: "All factories" link + factory switcher. */
  nav?: ReactNode;
  /** Overview / Board / Routines tab strip, under the title. */
  tabs?: ReactNode;
};

function Header({ data, stale, staleMinutes, nav, controls, tabs }: Pick<OverviewViewProps, "data" | "stale" | "staleMinutes" | "nav" | "controls" | "tabs">) {
  return (
    <header className="flex min-w-0 flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        {nav}
        <h1 className="m-0 truncate text-title leading-tight font-semibold tracking-tight text-ink">Overview</h1>
        {tabs}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {stale && <Badge tone="warn" dot>{staleMinutes ? `Stale · updated ${staleMinutes} min ago` : "Stale · updated just now"}</Badge>}
        {controls ?? (data && (data.daemon.installed ? <Badge tone="ok" dot>Daemon installed</Badge> : <Badge tone="warn" dot>Not installed</Badge>))}
      </div>
    </header>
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
      <MetricChart label="Time per task" tone="accent" unit="min / task" deltaUnit=" min" loading={loading} value={minutesPerTask(m?.throughput_per_hour)} series={m ? minutesSeries(m.series.throughput) : none} delta={m ? minutesDelta(m.throughput_per_hour, m.deltas.throughput) : null} />
    </div>
  );
}

function Pipeline({ data, loading, onSelectStage, selected, actions }: { data?: Overview; loading?: boolean; onSelectStage?: (id: StageId) => void; selected?: StageId; actions?: ActionsCtx }) {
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
    <Panel title="Pipeline" subtitle="Every plan and task, from planning to released">
      {empty && <p data-empty-caption className="m-0 text-label text-ink-2">Nothing in the pipeline yet. Approve a plan to start.</p>}
      {loading ? (
        <ol aria-label="Pipeline stages" aria-busy="true" className="m-0 flex list-none flex-col gap-2 p-0">
          {Array.from({ length: 6 }, (_, i) => <li key={i} data-skeleton className="skeleton h-16 rounded-lg bg-panel" />)}
        </ol>
      ) : data && stage ? (
        <>
          <div className="relative">
            <div aria-hidden="true" data-pipeline-track className="pipeline-track absolute inset-x-5 top-5 h-0.5 -translate-y-1/2" />
            <div role="tablist" aria-label="Pipeline stages" className="relative z-10 flex justify-between gap-1">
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
                    className="flex flex-1 flex-col items-center gap-1 rounded-md bg-transparent focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <span className={cn("pipeline-node flex size-10 items-center justify-center rounded-pill text-body leading-tight font-semibold tabular-nums transition-colors duration-150", TAB_TONE[meta.tone], TAB_INK[meta.tone], on ? "ring-2 ring-ink" : "hover:brightness-95", meta.tone === "running" && s.count > 0 && "pipeline-glow")}>
                      <span data-count>{fmtCount(s.count)}</span>
                    </span>
                    <span className="text-caption tracking-tight whitespace-nowrap text-ink-2">{SHORT_LABEL[s.id]}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <StagePanel data={data} stage={stage} onSelectStage={onSelectStage} actions={actions} />
        </>
      ) : null}
    </Panel>
  );
}

function StagePanel({ data, stage, onSelectStage, actions }: { data: Overview; stage: Overview["stages"][number]; onSelectStage?: (id: StageId) => void; actions?: ActionsCtx }) {
  const meta = STAGE_META[stage.id];
  const { shown, more } = stageItems(stage);
  const d = useItemDrawer("stage-row");
  return (
    <div role="tabpanel" id="stage-panel" aria-labelledby={`stage-tab-${stage.id}`} className="flex min-w-0 flex-col gap-2">
      <p className="m-0 text-label text-ink-2">{`${meta.label} · ${items(stage.count)} · newest first`}</p>
      {shown.length === 0 ? (
        <p className="m-0 text-body text-ink-2">{`Nothing in ${meta.label}.`}</p>
      ) : (
        <ul data-stage-items className={SCROLL_LIST}>
          {shown.map((it) => {
            const when = ago(it.since, data.generated_at);
            const id = it.kind === "task" ? it.id : it.kind;
            return (
              <ListRow
                key={it.id}
                title={it.title || it.id}
                subtitle={id}
                trailing={when ? <span data-when className="text-caption whitespace-nowrap text-ink-2">{when}</span> : undefined}
                media={isRunning(it.status) ? <Spinner size="sm" decorative /> : <FileText aria-hidden="true" className="stroke-icon size-4" />}
                id={`stage-row-${it.id}`}
                onClick={actions ? () => d.setOpen(it) : undefined}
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
      {d.open && actions && <ItemDrawer ctx={actions} item={d.open} onClose={d.close} />}
    </div>
  );
}

function needsYouSub(it: OverviewItem, now: string): string {
  const kind = it.kind === "task" ? it.id : it.kind === "plan-blocked" ? `Review blocked · ${it.blockers ?? 0} blockers` : it.kind;
  const when = ago(it.since, now);
  return when ? `${kind} · ${when}` : kind;
}

function NeedsYou({ data, actions }: { data: Overview; actions?: ActionsCtx }) {
  const b = data.off_path.find((x) => x.id === "needs_you");
  const d = useItemDrawer("needs-row");
  if (!b) return null;
  return (
    <Panel title="Needs you" subtitle={b.count ? (actions ? "Waiting on a human decision · click an item for details" : "Waiting on a human decision") : "Nothing is waiting on you"} badge={<Badge tone={b.count ? "human" : "neutral"}>{fmtCount(b.count)}</Badge>}>
      {b.items.length > 0 && (
        <ul data-needs-items className={SCROLL_LIST}>
          {b.items.map((it) => (
            <ListRow key={it.id} id={`needs-row-${it.id}`} onClick={actions ? () => d.setOpen(it) : undefined} title={it.title || it.id} subtitle={needsYouSub(it, data.generated_at)} media={<CircleAlert aria-hidden="true" className="stroke-icon size-4 text-human-ink" />} trailing={actions && <ItemActions ctx={actions} item={it} />} />
          ))}
        </ul>
      )}
      {d.open && actions && <ItemDrawer ctx={actions} item={d.open} onClose={d.close} needsYou />}
      {b.count > b.items.length && <p className="m-0 text-caption text-ink-2">{`Showing ${b.items.length} of ${fmtCount(b.count)}`}</p>}
    </Panel>
  );
}

function Recent({ data, loading, actions }: { data?: Overview; loading?: boolean; actions?: ActionsCtx }) {
  const recent = data?.recent ?? [];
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
      {loading ? (
        <ul aria-busy="true" className="m-0 flex flex-col gap-2 p-0">
          {Array.from({ length: 10 }, (_, i) => <li key={i} data-skeleton className="skeleton h-12 list-none rounded-md bg-panel" />)}
        </ul>
      ) : recent.length === 0 ? (
        <EmptyState title="No tasks yet" description="Tasks appear here once the factory runs a plan." />
      ) : (
        <ul data-recent-items className={SCROLL_LIST}>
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
      <Header data={data} stale={p.stale} staleMinutes={p.staleMinutes} nav={p.nav} controls={p.controls} tabs={p.tabs} />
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
            <Metrics data={data} loading={loading && !data} />
            <Recent data={data} loading={loading && !data} actions={p.actions} />
          </div>
          <div className="flex min-w-0 flex-col gap-6">
            {data && !data.daemon.installed && (
              <Panel title="Daemon" badge={<Badge tone="warn" dot>Not installed</Badge>}>
                <p className="m-0 text-body text-ink-2">The daemon is not installed for this factory.</p>
                {p.onInstallDaemon && <div><Button size="sm" variant="primary" onClick={p.onInstallDaemon}>Install daemon</Button></div>}
              </Panel>
            )}
            {data && <NeedsYou data={data} actions={p.actions} />}
            <Pipeline data={data} loading={loading && !data} onSelectStage={p.onSelectStage} selected={p.selected} actions={p.actions} />
          </div>
        </div>
      )}
    </main>
  );
}
