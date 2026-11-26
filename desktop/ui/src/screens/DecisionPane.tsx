import type { ReactNode } from "react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { Panel } from "@/components/ds/Panel";
import { Spinner } from "@/components/ds/Spinner";
import { canApproveDecision, improveCommand, isHumanTierPlan, releaseTaskIdOf, type ActionError, type Binding, planIdOf } from "@/actions";
import { KIND_META, decisionKind, decisionLabel, isRevising, evidenceLines, planChipFor, planLabel, releaseView, type ReleaseView } from "@/inbox";
import type { Overview, OverviewItem } from "@/overview";
import { SlideOver } from "@/components/shell/SlideOver";
import { TaskFull } from "./Detail";
import { PlanChip } from "./PlanChip";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { BindingDetails, ErrorLine } from "./NeedsYouActions";
import { ItemSheetBody, type Load as LoadT } from "./TaskActions";
import type { TaskLive } from "./task/useTaskLive";
import { PageFrame } from "./detail/DetailPage";

/** What the pane shows as evidence; loaded by the live screen, passed in ready-made (R10). */
export type DecisionDetails =
  | { kind: "plan"; binding: Binding }
  | { kind: "task"; live: TaskLive }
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

type Spec = { evidence: ReactNode; primary?: { label: string; destructive?: boolean; disabled?: boolean }; secondary?: string; secondaryDisabled?: boolean; note?: string; autonomous?: { disabled: boolean; reason?: string };
  /** Shown with the note; kept off the evidence so pages can show it without the evidence. */
  extra?: ReactNode;
  /** What the CTAs approve, for pages that do not render the binding evidence. */
  binding?: ReactNode;
};

/** For pages that show the task / plan instead of the binding: the binding's non-ready state with Reload / Retry, or one line naming what Approve binds to. */
function bindingCta(b: Binding, reload: () => void): ReactNode {
  if (b.status !== "ready") return <BindingDetails b={b} onReload={reload} />;
  if (b.details.kind !== "plan") return null;
  const p = b.details.show;
  return <p className="m-0 text-caption text-ink-2">{`Approves ${p.title || p.plan.id}${p.revision ? ` revision ${p.revision}` : ""} as reviewed: ${p.review?.verdict ?? "no review"}`}</p>;
}

function spec(item: OverviewItem, details: DecisionDetails, actions: DecisionActions, onOpenPlan: (id: string) => void): Spec | null {
  const reload = actions.onReload ?? (() => undefined);
  switch (decisionKind(item)) {
    case "plan": {
      const b = details.kind === "plan" ? details.binding : ({ status: "loading" } as Binding);
      return { evidence: <BindingDetails b={b} onReload={reload} />, primary: { label: "Approve", disabled: !canApproveDecision(b) }, secondary: "Reject", autonomous: isHumanTierPlan(b) ? { disabled: true, reason: "Tier HUMAN: the planner marked a step that needs you, so this plan can't run autonomously." } : { disabled: !canApproveDecision(b) }, binding: bindingCta(b, reload) };
    }
    case "plan-blocked": {
      const b = details.kind === "plan" ? details.binding : ({ status: "loading" } as Binding);
      const revising = isRevising(item);
      return {
        evidence: <BindingDetails b={b} onReload={reload} revising={revising} />,
        primary: { label: revising ? "Revising…" : "Revise…", disabled: revising || !actions.onRevise },
        secondary: "Reject",
        secondaryDisabled: revising,
        binding: bindingCta(b, reload),
        note: revising
          ? `Review blocked · ${item.blockers ?? 0} blockers. The planner is revising it; the review runs again after.`
          : `Review blocked · ${item.blockers ?? 0} blockers. Revise sends it back to the planner; the review runs again after.`,
      };
    }
    case "plan-stuck":
      return {
        evidence: details.kind === "task" ? <TaskFull live={details.live} onOpenPlan={onOpenPlan} /> : null,
        extra: item.log_line ? (
          <Panel surface="panel" title="First log line">
            <code className="block whitespace-pre-wrap break-words text-caption text-ink">{item.log_line}</code>
          </Panel>
        ) : null,
        primary: { label: "Retry review", disabled: !item.task_id }, secondary: "Cancel task", secondaryDisabled: !item.task_id,
        note: `Review stuck · ${item.error_code || item.status}. The reviewer finished without a result and the automatic retry did not help; Retry runs it again (efk unblock).`,
      };
    case "task": case "release":
      return {
        evidence: details.kind === "task" ? (
          <>
            <TaskFull live={details.live} onOpenPlan={onOpenPlan} />
            {details.live.show.status === "error" && actions.onReload && <div><Button size="sm" onClick={actions.onReload}>Reload</Button></div>}
          </>
        ) : <Loading />,
        primary: { label: decisionKind(item) === "release" ? "Release" : "Unblock" }, secondary: decisionKind(item) === "release" ? undefined : "Cancel task",
      };
    case "effect":
      return { evidence: <ItemSheetBody item={item} />, primary: { label: "Approve", destructive: true } };
    case "config": {
      const b = details.kind === "config" ? details.binding : ({ status: "loading" } as Binding);
      return { evidence: <BindingDetails b={b} onReload={reload} />, primary: { label: "Apply", disabled: !canApproveDecision(b) }, binding: bindingCta(b, reload) };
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
  const evidence = k === "task" || k === "release" || k === "plan-stuck" ? s.evidence : <Panel surface="panel" title="Details">{s.evidence}</Panel>;
  const extras = (
    <>
      {s.extra}
      {s.note && <p className="m-0 text-label text-ink-2">{s.note}</p>}
      {actions.error && <ErrorLine error={actions.error} />}
    </>
  );
  const body = (
    <>
      {release && <Evidence release={release} />}
      {evidence}
      {extras}
    </>
  );
  // Design system: pill buttons at their natural width (size sm, as on every other screen); one wrapping row; never flex-1 / w-full.
  const footer = (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {s.primary && (
          <Button primaryAction size="sm" variant={s.primary.destructive ? "destructive" : "primary"} disabled={s.primary.disabled || Boolean(actions.autoBusy)} loading={actions.busy && !actions.autoBusy} onClick={k === "plan-blocked" ? actions.onRevise : actions.onPrimary}>
            {s.primary.label}
          </Button>
        )}
        {s.secondary && <Button size="sm" variant="destructive-outline" disabled={actions.busy || s.secondaryDisabled} onClick={actions.onSecondary}>{s.secondary}</Button>}
        {k === "improve" && (
          <Button primaryAction size="sm" variant="primary" onClick={() => actions.onCopy?.(improveCommand(item))}>Copy command</Button>
        )}
        {s.autonomous && <Button size="sm" variant="secondary" disabled={s.autonomous.disabled || actions.busy} loading={actions.autoBusy} onClick={actions.onAutonomous}>Approve and run autonomously…</Button>}
      </div>
      {s.autonomous?.reason && <p className="m-0 text-caption text-ink-2">{s.autonomous.reason}</p>}
    </>
  );
  return { title: item.title || item.id, subtitle, body, evidence, extras, binding: s.binding ?? null, footer };
}

/** The open decision in the slide-over (R1: the pane is never a permanent column). */
export function DecisionPane(props: DecisionPaneProps & { onClose: () => void }) {
  const p = decisionParts(props);
  if (!p) return null;
  return <SlideOver title={p.title} subtitle={p.subtitle} footer={p.footer} onClose={props.onClose}>{p.body}</SlideOver>;
}

/** Release evidence for an effect decision whose task is known (the merge of a passed task); else null. */
export function decisionRelease(data: Overview, details: DecisionDetails, now: Date): ReleaseView | null {
  return details.kind === "effect" && details.taskId.status === "ready" ? releaseView(data, details.taskId.data, now) : null;
}

/** A Needs-you decision as a page: evidence in main, its buttons above the right column. */
export function DecisionPageView(props: DecisionPaneProps & { top: ReactNode }) {
  const p = decisionParts(props);
  if (!p) return null;
  return <PageFrame top={props.top} kicker="Needs you" title={p.title} meta={p.subtitle} main={p.body} actions={p.footer} />;
}
