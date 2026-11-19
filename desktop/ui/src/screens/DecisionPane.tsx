import type { ReactNode } from "react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { Panel } from "@/components/ds/Panel";
import { Spinner } from "@/components/ds/Spinner";
import { canApproveDecision, fmtStarted, improveCommand, type ActionError, type Binding, type TaskShow } from "@/actions";
import { KIND_META, decisionKind, evidenceLines, type ReleaseView } from "@/inbox";
import type { OverviewItem } from "@/overview";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { recentStatus } from "@/time";
import { BindingDetails, ErrorLine } from "./NeedsYouActions";
import { ItemSheetBody, type Load } from "./TaskActions";

/** What the pane shows as evidence; loaded by the live screen, passed in ready-made (R10). */
export type DecisionDetails =
  | { kind: "plan"; binding: Binding }
  | { kind: "task"; load: Load<TaskShow> }
  | { kind: "config"; binding: Binding }
  | { kind: "effect"; taskId: Load<string | null> }
  | { kind: "item" };

export type DecisionActions = {
  onPrimary?: () => void;
  onSecondary?: () => void;
  onReload?: () => void;
  onCopy?: (text: string) => void;
  busy: boolean;
  error?: ActionError | null;
};

const Loading = () => <p role="status" className="m-0 flex items-center gap-2 text-body text-ink-2"><Spinner size="sm" decorative />Loading details</p>;

function TaskBody({ load, onReload }: { load: Load<TaskShow>; onReload?: () => void }) {
  if (load.status === "loading") return <Loading />;
  if (load.status === "error") return <div className="flex flex-col gap-2"><ErrorLine error={load.error} />{onReload && <div><Button size="sm" onClick={onReload}>Reload</Button></div>}</div>;
  const t = load.data;
  return (
    <div className="flex flex-col gap-2">
      <p className="m-0 text-label text-ink-2">{`${recentStatus(t.status).label} · attempt ${t.attempt}`}</p>
      {t.last_error && <p className="m-0 text-label text-bad-ink">{`Last error: ${t.last_error}`}</p>}
      {t.runs.length === 0 ? <p className="m-0 text-label text-ink-2">No runs yet.</p> : (
        <ul aria-label="Runs" className="m-0 flex flex-col gap-1 p-0">
          {t.runs.map((r) => <li key={r.run_id} className="list-none text-caption text-ink">{`${r.run_id} · ${fmtStarted(r.started_at)} · ${r.outcome}`}</li>)}
        </ul>
      )}
    </div>
  );
}

type Spec = { evidence: ReactNode; primary?: { label: string; danger?: boolean; disabled?: boolean }; secondary?: string; note?: string };

function spec(item: OverviewItem, details: DecisionDetails, actions: DecisionActions): Spec | null {
  const reload = actions.onReload ?? (() => undefined);
  switch (decisionKind(item)) {
    case "plan": {
      const b = details.kind === "plan" ? details.binding : ({ status: "loading" } as Binding);
      return { evidence: <BindingDetails b={b} onReload={reload} />, primary: { label: "Approve", disabled: !canApproveDecision(b) }, secondary: "Reject" };
    }
    case "plan-blocked": {
      const b = details.kind === "plan" ? details.binding : ({ status: "loading" } as Binding);
      return { evidence: <BindingDetails b={b} onReload={reload} />, secondary: "Reject", note: `Review blocked · ${item.blockers ?? 0} blockers. Revise the plan to re-review it.` };
    }
    case "task":
      return { evidence: details.kind === "task" ? <TaskBody load={details.load} onReload={actions.onReload} /> : <Loading />, primary: { label: "Unblock" }, secondary: "Cancel task" };
    case "effect":
      return { evidence: <ItemSheetBody item={item} />, primary: { label: "Approve", danger: true } };
    case "config": {
      const b = details.kind === "config" ? details.binding : ({ status: "loading" } as Binding);
      return { evidence: <BindingDetails b={b} onReload={reload} />, primary: { label: "Apply", disabled: !canApproveDecision(b) } };
    }
    case "killswitch":
      return { evidence: <p className="m-0 text-label text-ink">The killswitch is on. Irreversible and financial effects are denied.</p>, primary: { label: "Turn off", danger: true } };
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

export function DecisionPane({ item, details, actions, release }: { item: OverviewItem; details: DecisionDetails; actions: DecisionActions; release?: ReleaseView | null }) {
  const k = decisionKind(item);
  const s = spec(item, details, actions);
  if (!k || !s) return null;
  const meta = KIND_META[k];
  return (
    <aside aria-label="Decision" className="relative flex w-96 shrink-0 flex-col gap-4 overflow-y-auto border-l border-line bg-card p-6">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1">
          <Badge tone={meta.tone}>{meta.label}</Badge>
          {release?.auto && <Badge tone="accent">Auto-releases</Badge>}
        </div>
        <h2 title={item.title || item.id} className="m-0 text-heading font-semibold leading-tight tracking-tight text-ink">{item.title || item.id}</h2>
        <p className="m-0 truncate text-label text-ink-2">{item.id}</p>
      </div>
      {release && <Evidence release={release} />}
      <Panel surface="panel" title="Details">{s.evidence}</Panel>
      {s.note && <p className="m-0 text-label text-ink-2">{s.note}</p>}
      {actions.error && <ErrorLine error={actions.error} />}
      <div className="mt-auto flex flex-col gap-2">
        <div className="flex gap-2">
          {s.primary && (
            <Button primaryAction variant={s.primary.danger ? "danger" : "primary"} className="flex-1" disabled={s.primary.disabled} loading={actions.busy} onClick={actions.onPrimary}>
              {s.primary.label}
            </Button>
          )}
          {s.secondary && <Button disabled={actions.busy} onClick={actions.onSecondary}>{s.secondary}</Button>}
          {k === "improve" && (
            <Button primaryAction variant="primary" className="flex-1" onClick={() => actions.onCopy?.(improveCommand(item))}>Copy command</Button>
          )}
        </div>
        <p className="m-0 text-center text-caption text-ink-2">J / K to move · Enter to act</p>
      </div>
    </aside>
  );
}
