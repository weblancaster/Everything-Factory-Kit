import type { ReactNode } from "react";
import { CheckCircle2, X, CircleAlert, FileText, Plus, Power, Rocket, Server, Settings2, Sparkles, Zap } from "lucide-react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { IconButton } from "@/components/ds/IconButton";
import { EmptyState } from "@/components/ds/EmptyState";
import { ListRow } from "@/components/ds/ListRow";
import { Panel } from "@/components/ds/Panel";
import { StatusIcon } from "@/components/ds/StatusIcon";
import type { Status } from "@/components/ds/status";
import type { ShellControls } from "@/components/shell/AppShell";
import { cn } from "@/lib/utils";
import { planIdOf, releaseTaskIdOf, type ActionError } from "@/actions";
import { KIND_META, decisionKind, decisionLabel, decisions, firstRun, isRevising, needsYouCount, planChipFor, planLabel, releaseView, rowActionsFor, stageHint, type DecisionKind, type RowAction } from "@/inbox";
import { STAGE_IDS, type Overview, type OverviewError, type OverviewItem } from "@/overview";
import { boardHashFor } from "@/routes";
import { ago } from "@/time";
import { ActivityList } from "./ActivityList";
import { ErrorLine } from "./NeedsYouActions";
import { DecisionPane, type DecisionActions, type DecisionDetails } from "./DecisionPane";
import { PlanChip } from "./PlanChip";
import { STAGE_META, fmtCount } from "./Overview";

export type InboxViewProps = {
  data?: Overview;
  error?: OverviewError | null;
  loading?: boolean;
  factoryId: string;
  factoryName: string;
  controls: ShellControls;
  /** Highlighted row (j/k); never opens anything by itself. */
  selected: string | null;
  onSelect: (id: string) => void;
  /** Details (button or Enter): opens the decision's page. */
  onOpen?: (id: string) => void;
  /** Open row: keeps aria-current while its panel is up. */
  open?: string | null;
  /** Plan chip click. */
  onOpenPlan?: (planId: string) => void;
  /** Inline no-input row actions (Unblock, Cancel, Turn off…). */
  onRowAction?: (item: OverviewItem, act: RowAction["act"]) => void;
  /** Busy row id while an inline action runs. */
  busyRow?: string | null;
  /** Failure of the last inline row action: efk error code plus remediation. */
  rowError?: ActionError | null;
  lastVisit: string | null;
  now: Date;
  /** Link to the full Activity view. */
  activityHref?: string;
  onTurnOffKillswitch?: () => void;
  onDaemon?: () => void;
  onRetry?: () => void;
  /** Opens the New request sheet; no button without it. */
  onNewRequest?: () => void;
  /** A saved draft exists: the button reads "Resume draft" with a dot. */
  hasDraft?: boolean;
  /** The all-clear banner was closed; the slot renders nothing. */
  allClearDismissed?: boolean;
  /** Shows the banner's close control; without it the banner is unchanged. */
  onDismissAllClear?: () => void;
};

/** Rows the Inbox activity panel shows before "View all". */
export const INBOX_ACTIVITY_ROWS = 12;

const KIND_ICON: Record<DecisionKind, typeof Zap> = {
  task: CircleAlert, plan: FileText, "plan-blocked": FileText, "plan-stuck": CircleAlert, effect: Zap, config: Settings2, killswitch: Power, improve: Sparkles, release: Rocket,
};

function Banner({ tone, icon: I, title, body, action }: { tone: "bad" | "warn"; icon: typeof Zap; title: string; body: string; action: ReactNode }) {
  return (
    <div role="status" className={cn("flex items-center gap-3 rounded-lg p-4", tone === "bad" ? "bg-bad-fill text-bad-ink" : "bg-warn-fill text-warn-ink")}>
      <I aria-hidden="true" className="stroke-icon size-5 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-body font-semibold">{title}</span>
        <span className="text-label">{body}</span>
      </div>
      {action}
    </div>
  );
}

function Banners({ controls, onTurnOffKillswitch, onDaemon }: Pick<InboxViewProps, "controls" | "onTurnOffKillswitch" | "onDaemon">) {
  const down = controls.daemon === "stopped" || controls.daemon === "not_installed";
  return (
    <>
      {controls.killswitch === true && (
        <Banner tone="bad" icon={Power} title="Killswitch is on" body="Irreversible and financial effects are denied. Building and verifying continue."
          action={<Button size="sm" variant="destructive" onClick={onTurnOffKillswitch}>Turn off…</Button>} />
      )}
      {down && (
        <Banner tone="warn" icon={Server} title={controls.daemon === "stopped" ? "Daemon is not running" : "Daemon is not installed"}
          body="Nothing is building. Queued tasks wait until it runs again."
          action={<Button size="sm" variant="primary" onClick={onDaemon}>{controls.daemon === "stopped" ? "Start daemon" : "Install daemon"}</Button>} />
      )}
    </>
  );
}

function PipelineStrip({ data, factoryId }: { data: Overview; factoryId: string }) {
  return (
    <ol aria-label="Pipeline" className="m-0 grid grid-cols-6 gap-2 p-0">
      {STAGE_IDS.map((id) => {
        const count = data.stages.find((s) => s.id === id)?.count ?? 0;
        const hint = stageHint(data, id);
        return (
          <li key={id} data-stage={id} className="list-none">
            <a href={boardHashFor(factoryId, id)}
              className={cn("flex h-full flex-col gap-0.5 rounded-lg bg-card p-3 text-ink no-underline shadow-1 hover:bg-panel focus-visible:outline-2 focus-visible:outline-focus", hint?.warn && "ring-1 ring-warn", count === 0 && "opacity-70")}>
              <span className="truncate text-caption text-ink-2">{STAGE_META[id].label}</span>
              <span data-count className="text-title font-semibold leading-tight tracking-tight tabular-nums text-ink">{fmtCount(count)}</span>
              <span className={cn("truncate text-caption", hint?.warn ? "text-warn-ink" : "text-ink-2")}>{hint?.text ?? "\u00a0"}</span>
            </a>
          </li>
        );
      })}
    </ol>
  );
}

function RowButtons({ item, kind, busy, onOpen, onRowAction }: { item: OverviewItem; kind: DecisionKind; busy: boolean; onOpen?: (id: string) => void; onRowAction?: InboxViewProps["onRowAction"] }) {
  return (
    <>
      {rowActionsFor(kind).map((a) => (
        <Button key={a.act} size="sm" variant={a.variant ?? "ghost"} disabled={busy || (a.act === "unblock" && kind === "plan-stuck" && !item.task_id) || (a.act === "revise" && isRevising(item))}
          onClick={() => (a.act === "details" ? onOpen?.(item.id) : onRowAction?.(item, a.act))}>
          {a.label}<span className="sr-only">{` ${item.title || item.id}`}</span>
        </Button>
      ))}
    </>
  );
}

function NeedsYou({ data, selected, open, onSelect, onOpen, onOpenPlan, onRowAction, busyRow, rowError }: Pick<InboxViewProps, "selected" | "open" | "onSelect" | "onOpen" | "onOpenPlan" | "onRowAction" | "busyRow" | "rowError"> & { data: Overview }) {
  const items = decisions(data);
  const total = needsYouCount(data);
  return (
    <Panel title="Needs you" subtitle={`${fmtCount(total)} ${total === 1 ? "decision" : "decisions"}`} badge={<Badge tone="human">{fmtCount(total)}</Badge>}>
      <ul className="m-0 flex flex-col gap-1 p-0">
        {items.map((it) => {
          const k = decisionKind(it)!;
          const I = KIND_ICON[k];
          const when = ago(it.since, data.generated_at);
          const sub = k === "plan-blocked" ? `${planIdOf(it.id)} · ${it.status === "revising" ? "revising" : `${it.blockers ?? 0} blockers`}` : k === "plan" ? planIdOf(it.id) : k === "release" ? releaseTaskIdOf(it.id) : k === "plan-stuck" ? `${it.plan_id ?? it.id} · ${it.error_code ?? it.status}` : it.id;
          const pid = planChipFor(it);
          return (
            <ListRow key={it.id} id={`decision-${it.id}`} current={it.id === selected || it.id === open} className="px-2" title={it.title || it.id}
              subtitle={when ? `${sub} · ${when}` : sub} media={<I aria-hidden="true" className="stroke-icon size-4 text-ink-2" />}
              trailing={
                <>
                  {pid && <PlanChip planId={pid} label={planLabel(data, pid)} onOpen={(id) => onOpenPlan?.(id)} />}
                  <Badge tone={KIND_META[k].tone}>{decisionLabel(it, k)}</Badge>
                  <RowButtons item={it} kind={k} busy={busyRow === it.id} onOpen={onOpen} onRowAction={onRowAction} />
                </>
              }
              onClick={() => { onSelect(it.id); onOpen?.(it.id); }} />
          );
        })}
      </ul>
      {rowError && <ErrorLine error={rowError} />}
      {total > items.length && <p className="m-0 text-caption text-ink-2">{`Showing ${items.length} of ${fmtCount(total)}`}</p>}
    </Panel>
  );
}

function NewRequestButton({ onClick, hasDraft, size = "md" }: { onClick: () => void; hasDraft?: boolean; size?: "sm" | "md" }) {
  return (
    <Button variant="primary" size={size} onClick={onClick}>
      <Plus aria-hidden="true" className="stroke-icon" />
      {hasDraft ? "Resume draft" : "New request"}
      {hasDraft && <span data-draft-dot="" aria-hidden="true" className="size-2 rounded-pill bg-card" />}
    </Button>
  );
}

/** Empty Inbox: nothing to decide yet, start with a request. */
function NothingToDecide({ onNewRequest, hasDraft }: { onNewRequest: () => void; hasDraft?: boolean }) {
  return (
    <Panel title="Needs you">
      <EmptyState title="Nothing to decide yet" description="Send a request; the planner drafts a plan and it lands here for your approval."
        action={<NewRequestButton size="sm" hasDraft={hasDraft} onClick={onNewRequest} />} />
    </Panel>
  );
}

function AllClear({ onDismiss }: { onDismiss?: () => void }) {
  return (
    <div role="status" className="flex items-center gap-4 rounded-lg bg-ok-fill p-5 text-ok-ink">
      <CheckCircle2 aria-hidden="true" className="stroke-icon size-8 shrink-0" />
      <div className="flex flex-col">
        <span className="text-heading font-semibold tracking-tight">You&apos;re all caught up</span>
        <span className="text-label">Nothing needs a decision.</span>
      </div>
      {onDismiss && <IconButton label="Dismiss" variant="ghost" size="sm" className="ml-auto" onClick={onDismiss} icon={<X className="stroke-icon" />} />}
    </div>
  );
}

/** Inbox centre column (pure): header, banners, pipeline strip, Needs you / All clear, Latest activity. */
export function InboxView(p: InboxViewProps) {
  const { data, error, loading, now } = p;
  const header = (
    <header className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h1 id="inbox-heading" tabIndex={-1} className="m-0 outline-none text-title font-semibold leading-tight tracking-tight text-ink">Inbox</h1>
        <p className="m-0 truncate text-label text-ink-2">{data ? `${p.factoryName} · updated ${ago(data.generated_at, now.toISOString())}` : p.factoryName}</p>
      </div>
      {p.onNewRequest && <NewRequestButton hasDraft={p.hasDraft} onClick={p.onNewRequest} />}
    </header>
  );
  if (!data) {
    return (
      <>
        {header}
        <Banners controls={p.controls} onTurnOffKillswitch={p.onTurnOffKillswitch} onDaemon={p.onDaemon} />
        {error ? (
          <Panel title="Inbox">
            <EmptyState tone="error" title={`Couldn't read the factory. ${error.code}`} description={error.remediation ?? error.message}
              action={p.onRetry && <Button size="sm" onClick={p.onRetry}>Retry</Button>} />
          </Panel>
        ) : (
          <ul aria-busy={loading ? "true" : undefined} className="m-0 flex flex-col gap-2 p-0">
            {Array.from({ length: 6 }, (_, i) => <li key={i} data-skeleton className="skeleton h-12 list-none rounded-md bg-panel" />)}
          </ul>
        )}
      </>
    );
  }
  const hasDecisions = decisions(data).length > 0;
  const first = firstRun(data);
  return (
    <>
      {header}
      <Banners controls={p.controls} onTurnOffKillswitch={p.onTurnOffKillswitch} onDaemon={p.onDaemon} />
      <PipelineStrip data={data} factoryId={p.factoryId} />
      {first && <GetStartedPane controls={p.controls} onDaemon={p.onDaemon} />}
      {hasDecisions ? <NeedsYou data={data} selected={p.selected} open={p.open} onSelect={p.onSelect} onOpen={p.onOpen} onOpenPlan={p.onOpenPlan} onRowAction={p.onRowAction} busyRow={p.busyRow} rowError={p.rowError} /> : first ? (p.onNewRequest ? <NothingToDecide onNewRequest={p.onNewRequest} hasDraft={p.hasDraft} /> : null) : p.allClearDismissed ? null : <AllClear onDismiss={p.onDismissAllClear} />}
      {!first && <InFlightPane data={data} onOpenPlan={p.onOpenPlan} />}
      <ActivityList data={data} lastVisit={p.lastVisit} now={now} limit={INBOX_ACTIVITY_ROWS} viewAllHref={p.activityHref} grow={!hasDecisions} onOpenPlan={p.onOpenPlan} />
    </>
  );
}

/** Nothing needs you: what is building and verifying right now, plus the queue size. */
export function InFlightPane({ data, onOpenPlan }: { data: Overview; onOpenPlan?: (planId: string) => void }) {
  const items = data.stages.filter((s) => s.id === "building" || s.id === "verifying").flatMap((s) => s.items);
  const queued = data.stages.find((s) => s.id === "queued")?.count ?? 0;
  return (
    <Panel title="In flight" subtitle={`${fmtCount(queued)} queued`}>
      {items.length === 0 ? <p className="m-0 text-label text-ink-2">Nothing is building or verifying.</p> : (
        <ul className="m-0 flex flex-col p-0">
          {items.map((it) => {
            const pid = planChipFor(it);
            return (
              <ListRow key={it.id} title={it.title || it.id} subtitle={it.id} media={<StatusIcon status="running" label={recentLabel(it.status)} />}
                trailing={pid ? <PlanChip planId={pid} label={planLabel(data, pid)} onOpen={(id) => onOpenPlan?.(id)} /> : undefined} />
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

const recentLabel = (status: string) => (status === "submitted" ? "Verifying" : "Building");

/** First run: the steps that get a new factory working. */
export function GetStartedPane({ controls, onDaemon }: { controls: ShellControls; onDaemon?: () => void }) {
  const daemonOk = controls.daemon === "running";
  const steps: { status: Status; title: string; caption: string; action?: ReactNode }[] = [
    { status: "ok", title: "Factory registered", caption: "efk init" },
    {
      status: daemonOk ? "ok" : "pending", title: "Daemon running", caption: "efk daemon install",
      action: daemonOk || controls.daemon === "unknown" ? undefined : <Button size="sm" variant="primary" primaryAction onClick={onDaemon}>{controls.daemon === "stopped" ? "Start daemon" : "Install daemon"}</Button>,
    },
    { status: "pending", title: "Add a first plan", caption: "Use New request to describe what to build; the draft plan appears here for your approval." },
  ];
  return (
    <Panel title="Get this factory running">
      <ol className="m-0 flex flex-col gap-3 p-0">
        {steps.map((x) => (
          <li key={x.title} className="flex list-none items-start gap-2">
            <StatusIcon status={x.status} label={x.status === "ok" ? "Done" : "To do"} className="mt-0.5 shrink-0" />
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-label font-medium text-ink">{x.title}</span>
              <span className="text-caption text-ink-2">{x.caption}</span>
              {x.action && <div>{x.action}</div>}
            </div>
          </li>
        ))}
      </ol>
    </Panel>
  );
}

/** The open decision's slide-over, or nothing (no permanent right column). */
export function InboxDecision({ data, decision, details, actions, now, onClose, onOpenPlan }: {
  data: Overview;
  now: Date;
  decision: OverviewItem | null;
  details: DecisionDetails;
  actions: DecisionActions;
  onClose: () => void;
  onOpenPlan?: (planId: string) => void;
}) {
  if (!decision) return null;
  const release = details.kind === "effect" && details.taskId.status === "ready" ? releaseView(data, details.taskId.data, now) : null;
  return <DecisionPane item={decision} details={details} actions={actions} release={release} plans={data.plans} onOpenPlan={onOpenPlan} onClose={onClose} />;
}
