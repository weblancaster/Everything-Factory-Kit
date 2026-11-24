import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ds/Button";
import { SlideOver } from "@/components/shell/SlideOver";
import { runAction, type ActionError } from "@/actions";
import type { ShellControls } from "@/components/shell/AppShell";
import { AUTONOMOUS_CEILING, AUTONOMY_PROBE_ARGV, autonomousNote, autonomyVisible, previewAutonomous, type AutonomyProbe, requestTitle, MAX_REQUEST_BYTES, planRoleOf, requestErrorCopy, sendRequest, suggestedId, utf8Bytes, validatePlanId, validateRequest } from "@/request";
import { boardHashFor, healthHash } from "@/routes";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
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
  /** Closes the sheet (Esc, backdrop, Close, Cancel, Done); ignored while sending. */
  onClose?: () => void;
  /** Clears the saved draft and the fields. */
  onDiscard?: () => void;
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

const REVIEW_NOTE = "The planner writes a draft plan. Nothing is built until you approve it in your Inbox.";

/** "⌘↵ to send" on macOS, "Ctrl+↵ to send" elsewhere. */
export function sendHint(platform: string | undefined = typeof navigator === "undefined" ? undefined : navigator.platform): string {
  return `${/mac|iphone|ipad/i.test(platform ?? "") ? "⌘↵" : "Ctrl+↵"} to send`;
}

/** Cmd+Enter / Ctrl+Enter in a field sends. */
export const isSendChord = (e: { key: string; metaKey: boolean; ctrlKey: boolean }): boolean => e.key === "Enter" && (e.metaKey || e.ctrlKey);

/** New request sheet (pure): right-edge SlideOver with the request, plan id, run mode and a phase-specific footer. */
export function NewRequestView(p: NewRequestViewProps) {
  const { phase } = p;
  const sending = phase.kind === "sending";
  const done = phase.kind === "success";
  const confirming = phase.kind === "confirm";
  const editing = phase.kind === "editing" || phase.kind === "error";
  const locked = sending || confirming;
  const auto = !!p.autonomyOption && !!p.autonomous;
  const textErr = p.touched ? validateRequest(p.text) : null;
  const idErr = validatePlanId(p.planId);
  const bytes = utf8Bytes(p.text.trim());
  const blocked = p.hasPlanRole === false;
  const canSend = !blocked && !sending && validateRequest(p.text) === null && idErr === null;
  const daemonDown = p.daemon === "stopped" || p.daemon === "not_installed";
  const suggested = suggestedId(p.text);
  const hasFields = p.text !== "" || p.planId !== "";
  const modeNote = auto ? autonomousNote() : REVIEW_NOTE;
  const onChord = (e: React.KeyboardEvent) => { if (isSendChord(e)) { e.preventDefault(); p.onSend?.(); } };
  const footer = done ? (
    <div className="flex justify-end gap-2">
      <a href={boardHashFor(p.factoryId, "planning")} onClick={() => p.onClose?.()}
        className="inline-flex h-10 items-center rounded-pill px-4 text-body font-medium text-ink no-underline hover:bg-panel focus-visible:outline-2 focus-visible:outline-focus">View in Pipeline</a>
      <Button variant="primary" onClick={p.onClose}>Done</Button>
    </div>
  ) : confirming ? (
    <div className="flex justify-end gap-2">
      <Button onClick={p.onBack}>Back</Button>
      <Button variant="primary" onClick={p.onConfirm}>Confirm and send</Button>
    </div>
  ) : (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>{editing && hasFields && <Button variant="ghost" onClick={p.onDiscard}>Discard draft</Button>}</div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="text-caption text-ink-2">{sendHint()}</span>
        <Button onClick={p.onClose} disabled={sending}>Cancel</Button>
        <Button variant="primary" loading={sending} disabled={!canSend && !sending} onClick={p.onSend}>{phase.kind === "error" ? "Try again" : "Send request"}</Button>
      </div>
    </div>
  );
  return (
    <SlideOver labelId="new-request-title" title="New request"
      subtitle={<p className="m-0 text-label text-ink-2">Describe what you want built. The planner turns it into a plan.</p>}
      footer={footer} onClose={() => { if (!sending) p.onClose?.(); }}>
      <div data-composer="" className="flex min-w-0 flex-col gap-4">
        {blocked && (
          <Note tone="warn" title="This factory has no planner role">
            <span>Add a role with <code className="font-mono">stage: PLAN</code> to efk.yaml (efk init adds <code className="font-mono">planner</code>), then run <code className="font-mono">efk apply</code>.</span>
          </Note>
        )}
        {phase.kind === "error" && (
          <Note tone="bad" title={`Couldn't send. ${phase.error.code}`}>
            <span>{requestErrorCopy(phase.error)}</span>
            {phase.error.code === "USAGE" && <div><UpdateEfkButton call={p.call} /></div>}
          </Note>
        )}
        {confirming && (
          <Note tone="warn" title="Confirm autonomous request">
            <span>{phase.what}</span>
          </Note>
        )}
        {done && (
          <Note tone="ok" title="Sent">
            <span>{phase.autonomous
              ? `The planner is working on “${phase.title || requestTitle(p.text) || phase.planId}” (${phase.planId}). It will run without approvals up to ${AUTONOMOUS_CEILING} once its plan review passes; a blocked review still waits for you.`
              : `The planner is working on “${phase.title || requestTitle(p.text) || phase.planId}” (${phase.planId}). Its draft plan appears in your Inbox for approval.`}</span>
          </Note>
        )}
        {done && daemonDown && (
          <Note tone="warn" title="The daemon isn't running">
            <span>The planner won&apos;t start until the daemon runs. <a href={healthHash(p.factoryId)} onClick={() => p.onClose?.()} className="text-warn-ink underline">Open Health</a></span>
          </Note>
        )}
        {!done && (
          <>
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="new-request-text" className="font-medium">Request</Label>
              <Textarea id="new-request-text" ref={p.inputRef} data-default-focus="" rows={10} className="resize-y" value={p.text} disabled={locked}
                placeholder="What should the factory build? Include the goal, constraints and how you'll know it works."
                aria-invalid={textErr ? true : undefined} aria-describedby={textErr ? "new-request-text-error new-request-count" : "new-request-count"}
                onKeyDown={onChord} onChange={(e) => p.onText?.(e.target.value)} />
              <div className="flex items-start justify-between gap-2">
                {textErr ? <p id="new-request-text-error" role="alert" className="m-0 text-caption text-bad-ink">{textErr}</p> : <span className="text-caption text-ink-2">Plain language is fine.</span>}
                <span className="flex shrink-0 items-center gap-2 text-caption tabular-nums">
                  {editing && p.text.trim() !== "" && <span data-draft-saved="" className="text-ink-2">Draft saved</span>}
                  <span id="new-request-count" className={bytes > MAX_REQUEST_BYTES ? "text-bad-ink" : "text-ink-2"}>{`${fmtKB(bytes)} / 64 KB`}</span>
                </span>
              </div>
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="new-request-id" className="font-medium">Plan id <span className="font-normal text-ink-2">(optional)</span></Label>
              <Input id="new-request-id" className="font-mono" value={p.planId} disabled={locked} placeholder={suggested || "from the request"}
                aria-invalid={idErr ? true : undefined} aria-describedby={idErr ? "new-request-id-help new-request-id-error" : "new-request-id-help"}
                onKeyDown={onChord} onChange={(e) => p.onPlanId?.(e.target.value)} />
              <p id="new-request-id-help" className="m-0 text-caption text-ink-2">
                {suggested ? <>Leave empty to use <code className="font-mono">{suggested}</code></> : "Generated from your request"}
              </p>
              {idErr && <p id="new-request-id-error" role="alert" className="m-0 text-caption text-bad-ink">{idErr}</p>}
            </div>
            <div className="flex min-w-0 flex-col gap-2" data-autonomy={p.autonomyOption ? "" : undefined}>
              {p.autonomyOption && (
                <>
                  <span className="text-label font-medium text-ink">Run mode</span>
                  <ToggleGroup type="single" aria-label="Run mode" value={p.autonomous ? "auto" : "review"} disabled={locked}
                    onValueChange={(v) => { if (v) p.onAutonomous?.(v === "auto"); }}>
                    <ToggleGroupItem value="review">Review plan first</ToggleGroupItem>
                    <ToggleGroupItem value="auto">Run autonomously</ToggleGroupItem>
                  </ToggleGroup>
                </>
              )}
              <p className="m-0 text-caption text-ink-2">{modeNote}</p>
            </div>
          </>
        )}
      </div>
    </SlideOver>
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

/** Stateful composer: reads PLAN roles from `config show`, sends `ask --file -` once (double submit is ignored). */
export function NewRequestComposer({ ctx, daemon, onClose }: { ctx: ActionsCtx; daemon: ShellControls["daemon"]; onClose: () => void }) {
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
  /** Explicit "Discard draft": empties the fields and removes the stored draft. */
  function discard() {
    clearDraft(ctx.factory, draftStore());
    setText("");
    setPlanId("");
    setAutonomous(false);
    setTouched(false);
    setPhase({ kind: "editing" });
    inputRef.current?.focus();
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
      autonomyOption={autonomyOption} autonomous={autonomous} onAutonomous={setAutonomous} inputRef={inputRef} onClose={onClose} onDiscard={discard}
      onConfirm={() => void confirm()} onBack={() => setPhase({ kind: "editing" })}
      onText={(v) => { setText(v); setTouched(true); setPhase(afterTyping(phase)); }}
      onPlanId={(v) => { setPlanId(v); if (phase.kind === "error") setPhase({ kind: "editing" }); }}
      onSend={() => void send()} />
  );
}
