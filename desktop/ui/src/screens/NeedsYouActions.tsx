import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Badge } from "@/components/ds/Badge";
import { Button, type ButtonVariant } from "@/components/ds/Button";
import { Spinner } from "@/components/ds/Spinner";
import { Button as UiButton } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  MAX_ANSWER, MAX_REASON, actionKind, answerError, canApprove, canApproveDecision, cancelArgv, createApproval, createReleaseFlow, createRunner, improveCommand, noteError, normalizeError, planIdOf, rejectArgv, releaseTaskIdOf, replyArgv, reviseArgv, unblockArgv,
  type ActionError, type Binding, type Call, type ConfigChange, type ItemRef, type PlanFinding, type PlanReview, type PlanShow, type RoutineDetail, type RunState,
} from "@/actions";

export type ActionsCtx = { call: Call; factory: string; onDone: () => Promise<unknown> | void };

const REMEDIATION: Record<string, string> = {
  STATUS_CHANGED: "The task changed since you opened this. Check its new status, then try again.",
  APPROVAL_STALE: "This item changed after you opened it. Close and reopen it to review the new version.",
  ACTION_REJECTED: "The app refused this action. Update the app, then try again.",
  COMMAND_FAILED: "The efk command did not finish. Try again; if it keeps failing, run it from a terminal.",
};

export const remediationFor = (e: ActionError) => e.remediation ?? REMEDIATION[e.code] ?? e.message;

export function useStore<S>(s: { get: () => S; subscribe: (f: () => void) => () => void }): S {
  return useSyncExternalStore(s.subscribe, s.get, s.get);
}

/** Inline failure: code plus the remediation, announced to assistive tech. */
export function ErrorLine({ error }: { error: ActionError }) {
  return (
    <p role="alert" className="m-0 text-caption text-bad-ink">
      {`${error.code}. ${remediationFor(error)}`}
    </p>
  );
}

const fmtVal = (v: unknown) => (v === null || v === undefined ? "none" : typeof v === "string" ? v : JSON.stringify(v));

export function ConfigDiff({ changes }: { changes: ConfigChange[] }) {
  if (changes.length === 0) return <p className="m-0 text-body text-ink-2">No changes to apply.</p>;
  return (
    <ul aria-label="Config changes" className="m-0 flex flex-col gap-2 p-0">
      {changes.map((c) => (
        <li key={c.path} className="list-none text-label text-ink">
          <span className="font-medium">{c.path}</span>
          <span className="text-ink-2">{`: ${fmtVal(c.from)} → ${fmtVal(c.to)}`}</span>
        </li>
      ))}
    </ul>
  );
}

/** One review finding: its id (what a revision answers), the text, and the plan line it points at. */
function Finding({ f }: { f: PlanFinding }) {
  return (
    <li className="flex list-none items-start gap-2 text-label text-ink">
      <Badge tone="neutral">{f.id}</Badge>
      <span className="min-w-0 break-words">{f.text}{f.line !== undefined && <span className="text-ink-2">{` · line ${f.line}`}</span>}{f.recommendation && <span className="block text-ink-2">{`Suggested change: ${f.recommendation}`}</span>}</span>
    </li>
  );
}

const counts = (r: PlanReview) => `${r.blocker_count ?? 0} blockers · ${r.note_count ?? 0} notes`;

function FindingLists({ blockers, notes }: { blockers?: PlanFinding[]; notes?: PlanFinding[] }) {
  return (
    <>
      {blockers && blockers.length > 0 && (
        <>
          <h3 className="m-0 text-label font-semibold text-ink">Blockers</h3>
          <ul aria-label="Blockers" className="m-0 flex flex-col gap-2 p-0">{blockers.map((b) => <Finding key={b.id} f={b} />)}</ul>
        </>
      )}
      {notes && notes.length > 0 && (
        <>
          <h3 className="m-0 text-label font-semibold text-ink">Notes</h3>
          <ul aria-label="Review notes" className="m-0 flex flex-col gap-2 p-0">{notes.map((n) => <Finding key={n.id} f={n} />)}</ul>
        </>
      )}
    </>
  );
}

/**
 * The reviewer's findings for a plan, shared by the plan pane and the "Open plan" slide-over:
 * blocked (current review), re-review (prior review's notes), unavailable, or no review yet.
 * `revising`: a revise task for this plan is queued or running.
 */
export function ReviewFindings({ show, revising }: { show: PlanShow; revising?: boolean }) {
  const r = show.review;
  const prior = show.prior_review;
  const gone = show.findings_unavailable === true;
  const muted = "m-0 text-label text-ink-2";
  const lost = <p className={muted}>The reviewer's notes for this review are missing or damaged and can't be recovered. Revise the plan to get a fresh review.</p>;
  if (!r && prior) {
    return (
      <div className="flex flex-col gap-2">
        <p className={muted}>Re-review in progress · the reviewer's notes from the last review:</p>
        {gone ? lost : <FindingLists blockers={show.prior_blockers} notes={show.prior_notes} />}
        <p className={muted}>The revised plan is waiting for review; these notes are what it answers.</p>
      </div>
    );
  }
  if (!r) return <p className={muted}>No review yet</p>;
  const blocked = r.verdict === "BLOCK";
  const head = [blocked ? "Review blocked" : `Review: ${r.verdict ?? "none"}`, counts(r), r.reviewer_model].filter(Boolean).join(" · ");
  return (
    <div className="flex flex-col gap-2">
      <p className={muted}>{head}</p>
      {gone ? (
        <>
          {lost}
          {blocked && <p className={muted}>CLI: <code>efk plan revise {show.plan.id}</code></p>}
        </>
      ) : <FindingLists blockers={show.blockers} notes={show.notes} />}
      {blocked && revising && <p className={muted}>Revision in progress · the planner is answering these notes.</p>}
    </div>
  );
}

export function PlanDetails({ show, revising }: { show: PlanShow; revising?: boolean }) {
  const r = show.review;
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-body font-medium text-ink">{show.title || show.plan.id}</p>
      <ReviewFindings show={show} revising={revising} />
      {r?.verdict === "BLOCK" && <p className="m-0 text-label text-ink-2">Revise it here, or edit the plan file and run efk plan add &lt;file&gt;; it comes back here after the review passes.</p>}
      {r?.verdict === "BLOCK" && show.blockers?.some((b) => b.recommendation) && <p className="m-0 text-label text-ink-2">Suggested changes come from the reviewer; the planner follows them or explains why not.</p>}
      <ul aria-label="Plan tasks" className="m-0 flex flex-col gap-3 p-0">
        {show.plan.tasks.map((t) => (
          <li key={t.id} className="list-none rounded-md border border-line p-3">
            <p className="m-0 text-body font-medium text-ink">{t.id}</p>
            <p className="m-0 text-label text-ink-2">{`Role: ${t.role ?? "none"} · Depends on: ${t.depends_on?.length ? t.depends_on.join(", ") : "none"}`}</p>
            <p className="m-0 mt-2 whitespace-pre-wrap text-label text-ink">{t.description ?? ""}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RoutineDetails({ show }: { show: RoutineDetail }) {
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-body font-medium text-ink">{show.id}</p>
      <p className="m-0 text-label text-ink-2">{`${show.text ?? show.schedule} · ${show.schedule} · ${show.timezone} · tier ${show.tier}`}</p>
      <ul aria-label="Routine tasks" className="m-0 flex flex-col gap-3 p-0">
        {(show.tasks ?? []).map((t) => (
          <li key={t.id} className="list-none rounded-md border border-line p-3">
            <p className="m-0 text-body font-medium text-ink">{t.id}</p>
            <p className="m-0 text-label text-ink-2">{`Role: ${t.role ?? "none"} · Depends on: ${t.depends_on?.length ? t.depends_on.join(", ") : "none"}`}</p>
            <p className="m-0 mt-2 whitespace-pre-wrap text-label text-ink">{t.description ?? ""}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Binding state → copy: loading, changed (+ Reload), error (+ Retry), or the plan/config body. */
export function BindingDetails({ b, onReload, revising }: { b: Binding; onReload: () => void; revising?: boolean }) {
  if (b.status === "loading") return <p role="status" className="m-0 flex items-center gap-2 text-body text-ink-2"><Spinner size="sm" decorative />Loading details</p>;
  if (b.status === "changed") {
    return (
      <div className="flex flex-col gap-2">
        <p role="alert" className="m-0 text-body text-ink">This item changed while you were reading it, so nothing was approved.</p>
        <div><Button size="sm" onClick={onReload}>Reload</Button></div>
      </div>
    );
  }
  if (b.status === "error") return <div className="flex flex-col gap-2"><ErrorLine error={b.error} /><div><Button size="sm" onClick={onReload}>Retry</Button></div></div>;
  if (b.details.kind === "plan") return <PlanDetails show={b.details.show} revising={revising} />;
  if (b.details.kind === "config") return <ConfigDiff changes={b.details.changes} />;
  if (b.details.kind === "routine") return <RoutineDetails show={b.details.show} />;
  return null;
}

/**
 * Native modal <dialog>: focus trap and Escape come from the platform (no extra bundle). Escape and a
 * click on the backdrop both close it, which is "No". `focusNo` puts initial focus on the No button.
 */
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return <CenteredModal title={title} onClose={onClose}>{children}</CenteredModal>;
}

function CenteredModal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    d?.querySelector<HTMLElement>("[data-default-focus]")?.focus();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="modal-title"
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}
      className="m-auto max-h-dvh w-full max-w-lg overflow-y-auto rounded-md border border-line bg-card p-0 text-ink backdrop:bg-ink/40"
    >
      <div className="flex flex-col gap-4 p-6">
        <h2 id="modal-title" className="m-0 text-body font-semibold">{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

/** Why the approval modal keeps Approve off for a ready binding (I-5: a plan needs review PASS); null when it may be approved or is not ready yet. */
export function approvalBlockReason(b: Binding): string | null {
  if (b.status !== "ready" || canApproveDecision(b)) return null;
  if (b.details.kind === "plan") return `The review is ${b.details.show.review?.verdict ?? "missing"}, so this plan can't be approved. Open Details to revise or reject it.`;
  if (b.details.kind === "config") return "Nothing to apply: the change list is empty.";
  return null;
}

/** "Do you approve <item>?" — No is the default focus; Escape and outside click equal No. */
export function ApprovalDialog({ ctx, item, onClose }: { ctx: ActionsCtx; item: ItemRef; onClose: () => void }) {
  const a = useMemo(() => createApproval(ctx.call, ctx.factory, { id: item.id, kind: item.kind, title: item.title }, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone, item.id, item.kind, item.title]);
  const b = useStore(a.binding);
  const run = useStore(a.runner.store);
  useEffect(() => { void a.load(); }, [a]);
  useEffect(() => { if (run.status === "success") onClose(); }, [run.status, onClose]);
  const pending = run.status === "pending";
  return (
    <Modal title={`Do you approve ${item.title || item.id}?`} onClose={onClose}>
      <BindingDetails b={b} onReload={() => void a.load()} />
      {approvalBlockReason(b) && <p className="m-0 text-label text-ink-2">{approvalBlockReason(b)}</p>}
      {run.status === "error" && <ErrorLine error={run.error} />}
      <div className="flex justify-end gap-2">
        <UiButton size="sm" data-default-focus onClick={onClose}>No</UiButton>
        <Button size="sm" variant="primary" disabled={!canApproveDecision(b)} loading={pending} onClick={() => void a.approve()}>Approve</Button>
      </div>
    </Modal>
  );
}

/** "Run autonomously": shows what the CLI says autonomy grants; No is the default focus. */
export function AutonomousApproveDialog({ title, what, pending, onConfirm, onClose }: { title: string; what: string; pending: boolean; onConfirm: () => void; onClose: () => void }) {
  return (
    <Modal title={`Approve “${title}” and run it autonomously?`} onClose={onClose}>
      <p className="m-0 text-body text-ink">{what}</p>
      <div className="flex justify-end gap-2">
        <UiButton size="sm" data-default-focus disabled={pending} onClick={onClose}>No</UiButton>
        <Button size="sm" variant="primary" loading={pending} onClick={onConfirm}>Run autonomously</Button>
      </div>
    </Modal>
  );
}

/** Plain confirm (no codes): runs once on the primary button. */
/** tone: "destructive" (default) for confirms that destroy, abandon or remove; "neutral" otherwise. */
export function ConfirmDialog({ title, confirmLabel, run, state, onClose, tone = "destructive" }: { title: string; confirmLabel: string; run: () => void; state: RunState; onClose: () => void; tone?: "destructive" | "neutral" }) {
  return (
    <Modal title={title} onClose={onClose}>
      {state.status === "error" && <ErrorLine error={state.error} />}
      <div className="flex justify-end gap-2">
        <Button size="sm" onClick={onClose}>No</Button>
        <Button size="sm" variant={tone === "neutral" ? "primary" : "destructive"} loading={state.status === "pending"} onClick={run}>{confirmLabel}</Button>
      </div>
    </Modal>
  );
}

/** Revise: an optional note for the planner, then `plan revise`. The review runs again; never approves. */
export function ReviseDialog({ ctx, item, onClose }: { ctx: ActionsCtx; item: ItemRef; onClose: () => void }) {
  const [note, setNote] = useState("");
  const r = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const s = useStore(r.store);
  useEffect(() => { if (s.status === "success") onClose(); }, [s.status, onClose]);
  const invalid = noteError(note);
  return (
    <Modal title={`Revise ${planIdOf(item.id)}?`} onClose={onClose}>
      <p className="m-0 text-body text-ink-2">The planner rewrites the plan to answer every blocker, then the review runs again. You still approve it here.</p>
      <label className="flex flex-col gap-1 text-label text-ink">
        Note for the planner (optional)
        <Textarea
          data-default-focus
          value={note}
          maxLength={MAX_REASON}
          rows={3}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      {invalid && <p role="alert" className="m-0 text-caption text-bad-ink">{invalid}</p>}
      {s.status === "error" && <ErrorLine error={s.error as ActionError} />}
      <div className="flex justify-end gap-2">
        <Button size="sm" onClick={onClose}>No</Button>
        <Button size="sm" variant="primary" disabled={invalid !== null} loading={s.status === "pending"} onClick={() => void r.run(reviseArgv(item, note))}>Revise</Button>
      </div>
    </Modal>
  );
}

/** Reply: the human's answer to a worker's question (`reply <task> --stdin`). The task runs again with it. */
export function ReplyDialog({ ctx, item, onClose }: { ctx: ActionsCtx; item: ItemRef & { question?: string }; onClose: () => void }) {
  const [answer, setAnswer] = useState("");
  const r = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const s = useStore(r.store);
  useEffect(() => { if (s.status === "success") onClose(); }, [s.status, onClose]);
  const invalid = answerError(answer);
  return (
    <Modal title={`Answer ${item.id}`} onClose={onClose}>
      <p className="m-0 text-body text-ink-2">The worker stopped to ask you. Your answer queues the task for its next run.</p>
      {item.question && <blockquote className="m-0 whitespace-pre-wrap break-words border-l-2 border-line pl-3 text-body text-ink">{item.question}</blockquote>}
      <label className="flex flex-col gap-1 text-label text-ink">
        Your answer
        <Textarea data-default-focus value={answer} maxLength={MAX_ANSWER} rows={5} onChange={(e) => setAnswer(e.target.value)} />
      </label>
      {answer !== "" && invalid && <p role="alert" className="m-0 text-caption text-bad-ink">{invalid}</p>}
      {s.status === "error" && <ErrorLine error={s.error as ActionError} />}
      <div className="flex justify-end gap-2">
        <Button size="sm" onClick={onClose}>Not now</Button>
        <Button size="sm" variant="primary" disabled={invalid !== null} loading={s.status === "pending"} onClick={() => void r.run(replyArgv(item.id), answer.trim())}>Send answer</Button>
      </div>
    </Modal>
  );
}

/** A one-click action (reject, unblock) with pending / error states. */
export function QuickAction({ ctx, label, argv, variant }: { ctx: ActionsCtx; label: string; argv: string[]; variant?: ButtonVariant }) {
  const r = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const s = useStore(r.store);
  return (
    <>
      <Button size="sm" variant={variant} loading={s.status === "pending"} onClick={() => void r.run(argv)}>{label}</Button>
      {s.status === "error" && <ErrorLine error={s.error} />}
    </>
  );
}

/** Cancel with a plain confirm; the dialog's status rides along as --expect-status. */
export function CancelTask({ ctx, taskId, status }: { ctx: ActionsCtx; taskId: string; status: string }) {
  const [open, setOpen] = useState(false);
  const r = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const s = useStore(r.store);
  useEffect(() => { if (s.status === "success") setOpen(false); }, [s.status]);
  return (
    <>
      <Button size="sm" variant="destructive-outline" onClick={() => { r.reset(); setOpen(true); }}>Cancel</Button>
      {open && <ConfirmDialog title={`Cancel ${taskId}?`} tone="destructive" confirmLabel="Cancel" state={s} run={() => void r.run(cancelArgv(taskId, status))} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Release: step 1, then (on APPROVAL_REQUIRED) the approval modal, then release again. */
export function ReleaseTask({ ctx, taskId }: { ctx: ActionsCtx; taskId: string }) {
  const f = useMemo(() => createReleaseFlow(ctx.call, ctx.factory, taskId, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone, taskId]);
  const s = useStore(f.store);
  const item = s.status === "approval" ? s.item : null;
  // After Approve succeeds the dialog's onDone runs release again, which executes the merge.
  const approvalCtx = useMemo(() => ({ ...ctx, onDone: () => f.finish() }), [ctx, f]);
  return (
    <>
      <Button size="sm" variant="primary" loading={s.status === "pending"} onClick={() => void f.start()}>Release</Button>
      {s.status === "error" && <ErrorLine error={s.error} />}
      {item && <ApprovalDialog ctx={approvalCtx} item={item} onClose={f.dismiss} />}
    </>
  );
}

/** Actions for one Needs you row, by kind. Improve rows are read-only and show the CLI command. */
/** True when `ItemActions` renders at least one control (so callers can skip an empty footer). */
export function hasItemActions(item: ItemRef & { status?: string; question?: string }): boolean {
  const kind = actionKind(item);
  return kind !== null && !(kind === "plan-stuck" && !item.task_id);
}

export function ItemActions({ ctx, item }: { ctx: ActionsCtx; item: ItemRef & { status?: string; question?: string } }) {
  const [open, setOpen] = useState(false);
  const kind = actionKind(item);
  if (!hasItemActions(item) || kind === null) return null;
  if (kind === "improve") return <code className="text-caption text-ink-2">{improveCommand(item)}</code>;
  if (kind === "plan-blocked") {
    return (
      <>
        {item.status !== "revising" && <QuickAction ctx={ctx} label="Reject" variant="destructive-outline" argv={rejectArgv(item)} />}
        <Button size="sm" disabled={item.status === "revising"} onClick={() => setOpen(true)}>{item.status === "revising" ? "Revising" : "Revise"}</Button>
        {open && <ReviseDialog ctx={ctx} item={item} onClose={() => setOpen(false)} />}
      </>
    );
  }
  if (kind === "release") return <ReleaseTask ctx={ctx} taskId={releaseTaskIdOf(item.id)} />;
  if (kind === "question") return (<><Button size="sm" variant="primary" onClick={() => setOpen(true)}>Reply</Button>{open && <ReplyDialog ctx={ctx} item={item} onClose={() => setOpen(false)} />}</>);
  if (kind === "task") return <QuickAction ctx={ctx} label="Unblock" argv={unblockArgv(item)} />;
  if (kind === "plan-stuck") return <QuickAction ctx={ctx} label="Retry" argv={unblockArgv(item)} />;
  const label = kind === "config" ? "Apply" : kind === "killswitch" ? "Turn off" : "Approve";
  return (
    <>
      {kind === "plan" && <QuickAction ctx={ctx} label="Reject" variant="destructive-outline" argv={rejectArgv(item)} />}
      <Button size="sm" variant="primary" onClick={() => setOpen(true)}>{label}</Button>
      {open && <ApprovalDialog ctx={ctx} item={item} onClose={() => setOpen(false)} />}
    </>
  );
}

export { normalizeError };
