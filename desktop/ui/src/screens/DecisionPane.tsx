import type { ReactNode } from "react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { Panel } from "@/components/ds/Panel";
import { Spinner } from "@/components/ds/Spinner";
import { canApproveDecision, improveCommand, isHumanTierPlan, releaseTaskIdOf, type ActionError, type Binding, type TaskLog, type TaskShow, planIdOf } from "@/actions";
import { KIND_META, decisionKind, decisionLabel, isRevising, evidenceLines, planChipFor, planLabel, type ReleaseView } from "@/inbox";
import type { Overview, OverviewItem } from "@/overview";
import { SlideOver } from "@/components/shell/SlideOver";
import { TaskFull } from "./Detail";
import { PlanChip } from "./PlanChip";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { BindingDetails, ErrorLine } from "./NeedsYouActions";
import { ItemSheetBody, type Load as LoadT } from "./TaskActions";

/** What the pane shows as evidence; loaded by the live screen, passed in ready-made (R10). */
export type DecisionDetails =
  | { kind: "plan"; binding: Binding }
  | { kind: "task"; load: LoadT<TaskShow>; log?: LoadT<TaskLog>; run?: string; onSelectRun?: (runId: string) => void }
  | { kind: "config"; binding: Binding }
  | { kind: "effect"; taskId: LoadT<string | null> }
  | { kind: "item" };

export type DecisionActions = {
  onPrimary?: () => void;
  /** plan-blocked: opens the Revise… dialog (optional note). */
  onRevise?: () => void;
  onSecondary?: () => void;
  /** plan: "Approve and run autonomously…" (previews, then a confirm dialog). */
  onAutonomous?: () => void;
  /** The autonomous flow is running: its own button shows the spinner, not Approve. */
  autoBusy?: boolean;
  onReload?: () => void;
  onCopy?: (text: string) => void;
  busy: boolean;
  error?: ActionError | null;
};

const Loading = () => <p role="status" className="m-0 flex items-center gap-2 text-body text-ink-2"><Spinner size="sm" decorative />Loading details</p>;

type Spec = { evidence: ReactNode; primary?: { label: string; destructive?: boolean; disabled?: boolean }; secondary?: string; secondaryDisabled?: boolean; note?: string; autonomous?: { disabled: boolean; reason?: string } };

function spec(item: OverviewItem, details: DecisionDetails, actions: DecisionActions, onOpenPlan: (id: string) => void): Spec | null {
  const reload = actions.onReload ?? (() => undefined);
  switch (decisionKind(item)) {
    case "plan": {
      const b = details.kind === "plan" ? details.binding : ({ status: "loading" } as Binding);
      return { evidence: <BindingDetails b={b} onReload={reload} />, primary: { label: "Approve", disabled: !canApproveDecision(b) }, secondary: "Reject", autonomous: isHumanTierPlan(b) ? { disabled: true, reason: "Tier HUMAN: the planner marked a step that needs you, so this plan can't run autonomously." } : { disabled: !canApproveDecision(b) } };
    }
    case "plan-blocked": {
      const b = details.kind === "plan" ? details.binding : ({ status: "loading" } as Binding);
      const revising = isRevising(item);
      return {
        evidence: <BindingDetails b={b} onReload={reload} revising={revising} />,
        primary: { label: revising ? "Revising…" : "Revise…", disabled: revising || !actions.onRevise },
        secondary: "Reject",
        secondaryDisabled: revising,
        note: revising
          ? `Review blocked · ${item.blockers ?? 0} blockers. The planner is revising it; the review runs again after.`
          : `Review blocked · ${item.blockers ?? 0} blockers. Revise sends it back to the planner; the review runs again after.`,
      };
    }
    case "plan-stuck":
      return {
        evidence: (
          <>
            {details.kind === "task" ? <TaskFull show={details.load} log={details.log ?? { status: "loading" }} onOpenPlan={onOpenPlan} selectedRun={details.run} onSelectRun={details.onSelectRun} /> : null}
            {item.log_line ? (
              <Panel surface="panel" title="First log line">
                <code className="block whitespace-pre-wrap break-words text-caption text-ink">{item.log_line}</code>
              </Panel>
            ) : null}
          </>
        ),
        primary: { label: "Retry review", disabled: !item.task_id }, secondary: "Cancel task", secondaryDisabled: !item.task_id,
        note: `Review stuck · ${item.error_code || item.status}. The reviewer finished without a result and the automatic retry did not help; Retry runs it again (efk unblock).`,
      };
    case "task": case "release":
      return {
        evidence: details.kind === "task" ? (
          <>
            <TaskFull show={details.load} log={details.log ?? { status: "loading" }} onOpenPlan={onOpenPlan} selectedRun={details.run} onSelectRun={details.onSelectRun} />
            {details.load.status === "error" && actions.onReload && <div><Button size="sm" onClick={actions.onReload}>Reload</Button></div>}
          </>
        ) : <Loading />,
        primary: { label: decisionKind(item) === "release" ? "Release" : "Unblock" }, secondary: decisionKind(item) === "release" ? undefined : "Cancel task",
      };
    case "effect":
      return { evidence: <ItemSheetBody item={item} />, primary: { label: "Approve", destructive: true } };
    case "config": {
      const b = details.kind === "config" ? details.binding : ({ status: "loading" } as Binding);
      return { evidence: <BindingDetails b={b} onReload={reload} />, primary: { label: "Apply", disabled: !canApproveDecision(b) } };
    }
    case "killswitch":
      return { evidence: <p className="m-0 text-label text-ink">The killswitch is on. Irreversible and financial effects are denied.</p>, primary: { label: "Turn off", destructive: true } };
    case "improve":
      return { evidence: <code className="break-all text-caption text-ink">{improveCommand(item)}</code>, note: "Promote it from a terminal; the app has no promote action." };
    default:
      return null;
  }
}

/** Right pane for the selected decision (pure): kind, title, evidence, and the existing actions. */
function Evidence({ release }: { release: ReleaseView }) {
  const ev = release.item.evidence!;
  return (
    <Panel surface="panel" title="Evidence" subtitle={`Recorded when gates passed · ${ev.head_sha.slice(0, 7)}`}>
      <ul aria-label="Release evidence" className="m-0 flex flex-col gap-2 p-0">
        {evidenceLines(ev, release.now).map((l) => (
          <li key={l.text} className="flex list-none items-start gap-2 text-label text-ink">
            <StatusIcon status={l.status} label={l.status === "ok" ? "OK" : l.status === "bad" ? "Problem" : l.status === "warn" ? "Warning" : "Not checked"} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{l.text}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export type DecisionPaneProps = {
  item: OverviewItem;
  details: DecisionDetails;
  actions: DecisionActions;
  release?: ReleaseView | null;
  /** `overview.plans` for the chip label (efk ≥ G1). */
  plans?: Overview["plans"];
  onOpenPlan?: (planId: string) => void;
};

/** The open decision as slide-over parts: title, subtitle (kind, id, plan chip), body, footer actions. */
export function decisionParts({ item, details, actions, release, plans, onOpenPlan = () => {} }: DecisionPaneProps) {
  const k = decisionKind(item);
  const s = spec(item, details, actions, onOpenPlan);
  if (!k || !s) return null;
  const meta = KIND_META[k];
  const pid = planChipFor(item);
  const subtitle = (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <Badge tone={meta.tone}>{decisionLabel(item, k)}</Badge>
      {release?.auto && <Badge tone="accent">Auto-releases</Badge>}
      {pid && <PlanChip planId={pid} label={planLabel({ plans }, pid)} onOpen={onOpenPlan} />}
      <span className="min-w-0 truncate text-label text-ink-2">{k === "plan" || k === "plan-blocked" ? planIdOf(item.id) : k === "release" ? releaseTaskIdOf(item.id) : item.id}</span>
    </div>
  );
  const body = (
    <>
      {release && <Evidence release={release} />}
      {k === "task" || k === "release" || k === "plan-stuck" ? s.evidence : <Panel surface="panel" title="Details">{s.evidence}</Panel>}
      {s.note && <p className="m-0 text-label text-ink-2">{s.note}</p>}
      {actions.error && <ErrorLine error={actions.error} />}
    </>
  );
  const footer = (
    <>
      <div className="flex gap-2">
        {s.primary && (
          <Button primaryAction variant={s.primary.destructive ? "destructive" : "primary"} className="flex-1" disabled={s.primary.disabled || Boolean(actions.autoBusy)} loading={actions.busy && !actions.autoBusy} onClick={k === "plan-blocked" ? actions.onRevise : actions.onPrimary}>
            {s.primary.label}
          </Button>
        )}
        {s.secondary && <Button variant="destructive-outline" disabled={actions.busy || s.secondaryDisabled} onClick={actions.onSecondary}>{s.secondary}</Button>}
        {k === "improve" && (
          <Button primaryAction variant="primary" className="flex-1" onClick={() => actions.onCopy?.(improveCommand(item))}>Copy command</Button>
        )}
      </div>
      {s.autonomous && (
        <>
          <Button variant="secondary" className="w-full" disabled={s.autonomous.disabled || actions.busy} loading={actions.autoBusy} onClick={actions.onAutonomous}>Approve and run autonomously…</Button>
          {s.autonomous.reason && <p className="m-0 text-caption text-ink-2">{s.autonomous.reason}</p>}
        </>
      )}
      <p className="m-0 text-center text-caption text-ink-2">Esc to close</p>
    </>
  );
  return { title: item.title || item.id, subtitle, body, footer };
}

/** The open decision in the slide-over (R1: the pane is never a permanent column). */
export function DecisionPane(props: DecisionPaneProps & { onClose: () => void }) {
  const p = decisionParts(props);
  if (!p) return null;
  return <SlideOver title={p.title} subtitle={p.subtitle} footer={p.footer} onClose={props.onClose}>{p.body}</SlideOver>;
}
