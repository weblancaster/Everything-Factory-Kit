import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ds/Button";
import { Button as UiButton } from "@/components/ui/button";
import { runAction, type ActionError } from "@/actions";
import type { ShellControls } from "@/components/shell/AppShell";
import { AUTONOMOUS_CEILING, AUTONOMY_PROBE_ARGV, autonomousNote, autonomyVisible, previewAutonomous, type AutonomyProbe, requestTitle, MAX_REQUEST_BYTES, planRoleOf, requestErrorCopy, sendRequest, suggestedId, utf8Bytes, validatePlanId, validateRequest } from "@/request";
import { boardHashFor, healthHash } from "@/routes";
import { cn } from "@/lib/utils";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { onAskSent, postAskFlags } from "@/postAsk";
import { UpdateEfkButton } from "@/efkUpdate";
import { clearDraft, draftStore, readDraft, writeDraft } from "@/draft";
import type { ActionsCtx } from "./NeedsYouActions";

export type NewRequestPhase =
  | { kind: "editing" }
  | { kind: "sending" }
  | { kind: "error"; error: ActionError }
  /** Autonomous send, step 2: the human reads `what` and confirms (token from the preview). */
  | { kind: "confirm"; what: string; token: string }
  | { kind: "success"; planId: string; autonomous?: boolean; title?: string };

export type NewRequestViewProps = {
  factoryId: string;
  text: string;
  planId: string;
  phase: NewRequestPhase;
  /** true / false from `config show`; null when unknown (Send stays enabled, the CLI decides). */
  hasPlanRole: boolean | null;
  daemon: ShellControls["daemon"];
  /** Show inline validation (after the first Send attempt or once the user has typed). */
  touched?: boolean;
  onText?: (v: string) => void;
  onPlanId?: (v: string) => void;
  onSend?: () => void;
  inputRef?: React.Ref<HTMLTextAreaElement>;
  /** Clears the success note. */
  onDismiss?: () => void;
  /** Show "Run autonomously" (false when the applied config already self-approves everything). */
  autonomyOption?: boolean;
  autonomous?: boolean;
  onAutonomous?: (v: boolean) => void;
  onConfirm?: () => void;
  onBack?: () => void;
  /** Tauri invoke for the Update efk button. */
  call?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
};

function Note({ tone, title, children }: { tone: "ok" | "warn" | "bad"; title: string; children?: React.ReactNode }) {
  return (
    <div role={tone === "bad" ? "alert" : "status"} data-note={tone}
      className={cn("flex flex-col gap-1 rounded-lg p-4 text-label", tone === "ok" ? "bg-ok-fill text-ok-ink" : tone === "warn" ? "bg-warn-fill text-warn-ink" : "bg-bad-fill text-bad-ink")}>
      <span className="font-semibold">{title}</span>
      {children}
    </div>
  );
}

const fmtKB = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

/** Inline New request composer (pure): sits under the Inbox header; the controls row slides down once there is text. */
export function NewRequestView(p: NewRequestViewProps) {
  const { phase } = p;
  const sending = phase.kind === "sending";
  const done = phase.kind === "success";
  const confirming = phase.kind === "confirm";
  const locked = sending || confirming;
  const auto = !!p.autonomyOption && !!p.autonomous;
  const textErr = p.touched ? validateRequest(p.text) : null;
  const idErr = validatePlanId(p.planId);
  const bytes = utf8Bytes(p.text.trim());
  const blocked = p.hasPlanRole === false;
  const canSend = !blocked && !sending && validateRequest(p.text) === null && idErr === null;
  const daemonDown = p.daemon === "stopped" || p.daemon === "not_installed";
  const reveal = p.text.length > 0 || sending || confirming;
  return (
    <section aria-label="New request" data-composer="" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <Label htmlFor="new-request-text" className="font-medium">New request</Label>
        <Textarea id="new-request-text" ref={p.inputRef} data-default-focus="" rows={reveal ? 4 : 1} value={p.text} disabled={locked}
          placeholder="What should the factory build? Include the goal, constraints and how you'll know it works."
          aria-invalid={textErr ? true : undefined} aria-describedby={textErr ? "new-request-text-error new-request-count" : "new-request-count"}
          onChange={(e) => p.onText?.(e.target.value)} />
        {reveal && (
          <div className="flex items-start justify-between gap-2">
            {textErr ? <p id="new-request-text-error" role="alert" className="m-0 text-caption text-bad-ink">{textErr}</p> : <span />}
            <span id="new-request-count" className={cn("shrink-0 text-caption tabular-nums", bytes > MAX_REQUEST_BYTES ? "text-bad-ink" : "text-ink-2")}>{`${fmtKB(bytes)} / 64 KB`}</span>
          </div>
        )}
      </div>
      {reveal && (
        <div data-controls="" className="flex min-w-0 animate-in fade-in-0 slide-in-from-top-2 flex-col gap-2 duration-200 motion-reduce:animate-none">
          <div className="flex min-w-0 flex-wrap items-end gap-3">
            <div className="flex min-w-40 flex-1 flex-col gap-1">
              <Label htmlFor="new-request-id" className="font-medium">Plan id <span className="font-normal text-ink-2">(optional)</span></Label>
              <Input id="new-request-id" className="font-mono" value={p.planId} disabled={locked} placeholder={suggestedId(p.text) || "from the request"}
                aria-invalid={idErr ? true : undefined} aria-describedby={idErr ? "new-request-id-error" : undefined} onChange={(e) => p.onPlanId?.(e.target.value)} />
            </div>
            {p.autonomyOption && (
              <label className="flex h-10 items-center gap-2 text-label font-medium text-ink" data-autonomy="">
                <Checkbox checked={!!p.autonomous} disabled={locked} onCheckedChange={(c) => p.onAutonomous?.(c === true)} />
                Run autonomously
              </label>
            )}
            <Button variant="primary" loading={sending} disabled={!canSend && !sending} onClick={p.onSend}>{phase.kind === "error" ? "Try again" : "Send request"}</Button>
          </div>
          {idErr && <p id="new-request-id-error" role="alert" className="m-0 text-caption text-bad-ink">{idErr}</p>}
          <p className="m-0 text-caption text-ink-2">{auto ? autonomousNote() : "The planner writes a draft plan. Nothing is built until you approve it in your Inbox."}</p>
        </div>
      )}
      {blocked && (
        <Note tone="warn" title="This factory has no planner role">
          <span>Add a role with <code className="font-mono">stage: PLAN</code> to efk.yaml (efk init adds <code className="font-mono">planner</code>), then run <code className="font-mono">efk apply</code>.</span>
        </Note>
      )}
      {confirming && (
        <Note tone="warn" title="Confirm autonomous request">
          <span>{phase.what}</span>
          <div className="mt-2 flex gap-2">
            <Button onClick={p.onBack}>Back</Button>
            <Button variant="primary" onClick={p.onConfirm}>Confirm and send</Button>
          </div>
        </Note>
      )}
      {phase.kind === "error" && (
        <Note tone="bad" title={`Couldn't send. ${phase.error.code}`}>
          <span>{requestErrorCopy(phase.error)}</span>
          {phase.error.code === "USAGE" && <div><UpdateEfkButton call={p.call} /></div>}
        </Note>
      )}
      {done && (
        <Note tone="ok" title="Sent">
          <span>{phase.autonomous
            ? `The planner is working on “${phase.title || requestTitle(p.text) || phase.planId}” (${phase.planId}). It will run without approvals up to ${AUTONOMOUS_CEILING} once its plan review passes; a blocked review still waits for you.`
            : `The planner is working on “${phase.title || requestTitle(p.text) || phase.planId}” (${phase.planId}). Its draft plan appears in your Inbox for approval.`}</span>
          <div className="flex items-center gap-3">
            <a href={boardHashFor(p.factoryId, "planning")} className="w-fit text-ok-ink underline focus-visible:outline-2 focus-visible:outline-focus">View in Pipeline</a>
            <UiButton variant="ghost" onClick={p.onDismiss} className="h-auto w-fit rounded-sm bg-transparent p-0 font-normal text-ok-ink underline hover:bg-transparent">Dismiss</UiButton>
          </div>
        </Note>
      )}
      {done && daemonDown && (
        <Note tone="warn" title="The daemon isn't running">
          <span>The planner won&apos;t start until the daemon runs. <a href={healthHash(p.factoryId)} className="text-warn-ink underline">Open Health</a></span>
        </Note>
      )}
    </section>
  );
}

export type ComposerFields = { text: string; planId: string; autonomous: boolean; phase: NewRequestPhase };
type SendResult = Awaited<ReturnType<typeof sendRequest>>;

/** Pure lifecycle: success resets to an empty, editable composer plus a status note; error keeps text and options. */
export function settleSend(f: ComposerFields, r: SendResult, auto?: boolean): ComposerFields {
  if (!r.ok) return { ...f, phase: { kind: "error", error: r.error } };
  return { text: "", planId: "", autonomous: false, phase: { kind: "success", planId: r.planId, autonomous: auto, title: requestTitle(f.text) } };
}

/** Typing a new request clears a stale error or success note. */
export const afterTyping = (phase: NewRequestPhase): NewRequestPhase => (phase.kind === "error" || phase.kind === "success" ? { kind: "editing" } : phase);

/** Stateful inline composer: reads PLAN roles from `config show`, sends `ask --file -` once (double submit is ignored). */
export function NewRequestComposer({ ctx, daemon }: { ctx: ActionsCtx; daemon: ShellControls["daemon"] }) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Restore this factory's draft (the composer is keyed by factory, so a switch remounts it).
  const [initial] = useState(() => readDraft(ctx.factory, draftStore()));
  const [text, setText] = useState(initial.text);
  const [planId, setPlanId] = useState(initial.planId);
  // A restored non-empty draft validates immediately (a whitespace-only one shows its error).
  const [touched, setTouched] = useState(initial.text !== "");
  const [phase, setPhase] = useState<NewRequestPhase>({ kind: "editing" });
  const inFlight = useRef(false);
  const cfg = useQuery({ queryKey: ["config-roles", ctx.factory], queryFn: () => runAction(ctx.call, ctx.factory, ["config", "show"]) as Promise<{ roles?: Record<string, { stage?: string }> }>, retry: 0 });
  const hasPlanRole = cfg.isError ? null : planRoleOf(cfg.data?.roles);
  // Probe once on open: hide "Run autonomously" when the applied config already self-approves everything.
  const probe = useQuery({ queryKey: ["autonomy-probe", ctx.factory], queryFn: () => runAction(ctx.call, ctx.factory, AUTONOMY_PROBE_ARGV) as Promise<AutonomyProbe>, retry: 0 });
  const autonomyOption = probe.isError ? false : autonomyVisible(probe.data);
  const [autonomous, setAutonomous] = useState(initial.autonomous);
  // Persist every change; a successful send empties the fields, which removes the key.
  useEffect(() => { writeDraft(ctx.factory, { text, planId, autonomous }, draftStore()); }, [ctx.factory, text, planId, autonomous]);
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  // After a successful send the composer is idle again: refocus the (re-enabled) input.
  useEffect(() => { if (phase.kind === "success") inputRef.current?.focus(); }, [phase.kind]);
  async function send() {
    setTouched(true);
    if (inFlight.current || hasPlanRole === false) return;
    if (validateRequest(text) || validatePlanId(planId)) return;
    inFlight.current = true;
    setPhase({ kind: "sending" });
    if (autonomyOption && autonomous) {
      const pv = await previewAutonomous(ctx.call, ctx.factory, text, planId, AUTONOMOUS_CEILING);
      inFlight.current = false;
      if (!mounted.current) return;
      setPhase(pv.ok ? { kind: "confirm", what: pv.what, token: pv.token } : { kind: "error", error: pv.error });
      return;
    }
    const r = await sendRequest(ctx.call, ctx.factory, text, planId);
    inFlight.current = false;
    if (!mounted.current) return;
    await finish(r);
  }
  async function confirm() {
    if (inFlight.current || phase.kind !== "confirm") return;
    const token = phase.token;
    inFlight.current = true;
    setPhase({ kind: "sending" });
    const r = await sendRequest(ctx.call, ctx.factory, text, planId, { ceiling: AUTONOMOUS_CEILING, token });
    inFlight.current = false;
    if (!mounted.current) return;
    await finish(r, true);
  }
  async function finish(r: SendResult, auto?: boolean) {
    const n = settleSend({ text, planId, autonomous, phase }, r, auto);
    setText(n.text);
    setPlanId(n.planId);
    setAutonomous(n.autonomous);
    setTouched(false);
    setPhase(n.phase);
    if (r.ok) {
      clearDraft(ctx.factory, draftStore());
      onAskSent(postAskFlags, queryClient, ctx.factory);
      try { await ctx.onDone(); } catch { /* the next poll refetches */ }
    }
  }
  return (
    <NewRequestView factoryId={ctx.factory} call={ctx.call} text={text} planId={planId} phase={phase} hasPlanRole={hasPlanRole} daemon={daemon} touched={touched}
      autonomyOption={autonomyOption} autonomous={autonomous} onAutonomous={setAutonomous} inputRef={inputRef} onDismiss={() => setPhase({ kind: "editing" })}
      onConfirm={() => void confirm()} onBack={() => setPhase({ kind: "editing" })}
      onText={(v) => { setText(v); setTouched(true); setPhase(afterTyping(phase)); }}
      onPlanId={(v) => { setPlanId(v); if (phase.kind === "error") setPhase({ kind: "editing" }); }}
      onSend={() => void send()} />
  );
}
