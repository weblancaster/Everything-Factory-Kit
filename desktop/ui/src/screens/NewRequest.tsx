import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ds/Button";
import { IconButton } from "@/components/ds/IconButton";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { AlertTriangle, Check, ChevronDown, CircleAlert, Sparkles, X } from "lucide-react";
import { Button as UiButton } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { runAction, type ActionError } from "@/actions";
import type { ShellControls } from "@/components/shell/AppShell";
import { requestTitle, MAX_REQUEST_BYTES, planRoleOf, requestErrorCopy, sendRequest, suggestedId, utf8Bytes, validatePlanId, validateRequest } from "@/request";
import { boardHashFor, healthHash } from "@/routes";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { onAskSent, postAskFlags } from "@/postAsk";
import { UpdateEfkButton } from "@/efkUpdate";
import { clearDraft, draftStore, readDraft, writeDraft } from "@/draft";
import type { ActionsCtx } from "./NeedsYouActions";
import { plannerTaskId } from "@/planLifecycle";
import { TaskTrace } from "./task/TaskLifecycle";
import { useTaskLive, type TaskLive } from "./task/useTaskLive";

export type NewRequestPhase =
  | { kind: "editing" }
  | { kind: "sending" }
  | { kind: "error"; error: ActionError }
  | { kind: "success"; planId: string; title?: string };

export type NewRequestViewProps = {
  factoryId: string;
  text: string;
  planId: string;
  phase: NewRequestPhase;
  /** true / false from `config show`; null when unknown (Send stays enabled, the CLI decides). */
  hasPlanRole: boolean | null;
  /** After a send: the planner task (`ask-<id>.plan`) as it picks the request up and drafts. */
  planner?: TaskLive | null;
  daemon: ShellControls["daemon"];
  /** Show inline validation (after the first Send attempt or once the user has typed). */
  touched?: boolean;
  onText?: (v: string) => void;
  onPlanId?: (v: string) => void;
  onSend?: () => void;
  inputRef?: React.Ref<HTMLTextAreaElement>;
  /** Closes the modal (Esc, backdrop, Close, Cancel, Done); ignored while sending. */
  onClose?: () => void;
  /** Clears the saved draft and the fields. */
  onDiscard?: () => void;
  /** Tauri invoke for the Update efk button. */
  call?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** Render the modal inside a portal (default true). Static-markup tests pass false. */
  portal?: boolean;
};

function Note({ tone, title, children }: { tone: "warn" | "bad"; title: string; children?: React.ReactNode }) {
  const Icon = tone === "bad" ? CircleAlert : AlertTriangle;
  return (
    <div role={tone === "bad" ? "alert" : "status"} data-note={tone}
      className={cn("flex items-start gap-3 rounded-lg p-4 text-label", tone === "warn" ? "bg-warn-fill text-warn-ink" : "bg-bad-fill text-bad-ink")}>
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-col gap-1">
        <span className="font-semibold">{title}</span>
        {children}
      </div>
    </div>
  );
}

const fmtKB = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

const NEXT_STEPS = ["Planner drafts a plan", "You review and approve it in your Inbox", "The factory builds it"];

/** "⌘↵ to send" on macOS, "Ctrl+↵ to send" elsewhere. */
export function sendHint(platform: string | undefined = typeof navigator === "undefined" ? undefined : navigator.platform): string {
  return `${/mac|iphone|ipad/i.test(platform ?? "") ? "⌘↵" : "Ctrl+↵"} to send`;
}

/** Cmd+Enter / Ctrl+Enter in a field sends. */
export const isSendChord = (e: { key: string; metaKey: boolean; ctrlKey: boolean }): boolean => e.key === "Enter" && (e.metaKey || e.ctrlKey);

/** New request modal (pure): centered Dialog with the request, plan id and a phase-specific footer. */
export function NewRequestView(p: NewRequestViewProps) {
  const { phase } = p;
  const sending = phase.kind === "sending";
  const done = phase.kind === "success";
  const editing = phase.kind === "editing" || phase.kind === "error";
  const locked = sending;
  const textErr = p.touched ? validateRequest(p.text) : null;
  const idErr = validatePlanId(p.planId);
  const bytes = utf8Bytes(p.text.trim());
  const blocked = p.hasPlanRole === false;
  const canSend = !blocked && !sending && validateRequest(p.text) === null && idErr === null;
  const daemonDown = p.daemon === "stopped" || p.daemon === "not_installed";
  const suggested = suggestedId(p.text);
  const advancedOpen = p.planId !== "" || idErr !== null;
  const hasFields = p.text !== "" || p.planId !== "";
  const onChord = (e: React.KeyboardEvent) => { if (isSendChord(e)) { e.preventDefault(); p.onSend?.(); } };
  const footer = done ? (
    <div className="flex justify-end gap-2">
      <a href={boardHashFor(p.factoryId, "planning")} onClick={() => p.onClose?.()}
        className="inline-flex h-10 items-center rounded-pill px-4 text-body font-medium text-ink no-underline hover:bg-panel focus-visible:outline-2 focus-visible:outline-focus">View on Board</a>
      <Button variant="primary" onClick={p.onClose}>Done</Button>
    </div>
  ) : (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>{editing && hasFields && <Button variant="ghost" onClick={p.onDiscard}>Discard draft</Button>}</div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="flex items-center gap-1.5 text-caption text-ink-2">
          <kbd className="rounded-md border border-line bg-panel px-1.5 font-mono text-caption text-ink-2">{sendHint().replace(/ to send$/, "")}</kbd>
          <span>to send</span>
        </span>
        <Button onClick={p.onClose} disabled={sending}>Cancel</Button>
        <Button variant="primary" loading={sending} disabled={!canSend && !sending} onClick={p.onSend}>{phase.kind === "error" ? "Try again" : "Send request"}</Button>
      </div>
    </div>
  );
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !sending) p.onClose?.(); }}>
      <DialogContent portal={p.portal} aria-describedby="new-request-desc" data-new-request-modal="" showCloseButton={false}
        className="w-full sm:max-w-2xl max-h-dvh flex flex-col p-0 gap-0"
        onOpenAutoFocus={(e) => {
          const el = document.querySelector<HTMLElement>("[data-default-focus]");
          if (el) { e.preventDefault(); el.focus(); }
        }}
        onEscapeKeyDown={(e) => { if (sending) e.preventDefault(); }}
        onPointerDownOutside={(e) => { if (sending) e.preventDefault(); }}>
        <div className="flex items-start justify-between gap-4 border-b border-line px-6 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-panel text-ink">
              <Sparkles aria-hidden="true" className="size-5" />
            </span>
            <div className="flex min-w-0 flex-col gap-1">
              <DialogTitle id="new-request-title">New request</DialogTitle>
              <DialogDescription id="new-request-desc" className="m-0">Describe what you want built. The planner turns it into a plan.</DialogDescription>
            </div>
          </div>
          <DialogClose asChild>
            <IconButton label="Close" icon={<X />} variant="ghost" size="sm" disabled={sending} />
          </DialogClose>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-6">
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
        {done && (
          <div role="status" data-note="ok" className="flex flex-col items-center gap-3 py-2 text-center">
            <span className="flex size-12 items-center justify-center rounded-lg bg-ok-fill text-ok-ink">
              <Check aria-hidden="true" className="size-6" />
            </span>
            <h3 className="m-0 text-heading font-semibold text-ink">Request sent</h3>
            <p className="m-0 text-label text-ink-2">{`The planner is working on “${phase.title || requestTitle(p.text) || phase.planId}” (${phase.planId}). Its draft plan appears in your Inbox for approval.`}</p>
          </div>
        )}
        {done && p.planner?.show.status === "ready" && (
          <section aria-label="Planner" className="flex flex-col gap-2">
            <h3 className="m-0 text-label font-semibold text-ink">Planner</h3>
            <TaskTrace t={p.planner.show.data} live={p.planner} />
          </section>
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
              <Textarea id="new-request-text" ref={p.inputRef} data-default-focus="" rows={8} className="resize-y" value={p.text} disabled={locked}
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
            <ol aria-label="What happens next" className="m-0 flex list-none flex-col gap-2 p-0">
              {NEXT_STEPS.map((t, n) => (
                <li key={t} className="flex items-center gap-3 text-label text-ink">
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-panel text-caption font-semibold tabular-nums text-ink">{n + 1}</span>
                  <span>{t}</span>
                </li>
              ))}
            </ol>
            <p className="m-0 text-caption text-ink-2">Nothing is built until you approve it.</p>
            <Collapsible defaultOpen={advancedOpen} className="flex flex-col gap-3">
              <CollapsibleTrigger asChild>
                <UiButton variant="ghost" size="sm" className="group -ml-3 self-start">
                  <span>Advanced</span>
                  <ChevronDown aria-hidden="true" className="transition-transform duration-150 motion-reduce:transition-none group-data-[state=open]:rotate-180" />
                  {suggested && <span className="font-mono text-caption font-normal text-ink-2 group-data-[state=open]:hidden">{`id: ${suggested}`}</span>}
                </UiButton>
              </CollapsibleTrigger>
              <CollapsibleContent>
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
              </CollapsibleContent>
            </Collapsible>
          </>
        )}
      </div>
        </div>
        <DialogFooter className="border-t border-line px-6 py-4 sm:flex-col sm:justify-start">{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export type ComposerFields = { text: string; planId: string; phase: NewRequestPhase };
type SendResult = Awaited<ReturnType<typeof sendRequest>>;

/** Pure lifecycle: success resets to an empty, editable composer plus a status note; error keeps the text and plan id. */
export function settleSend(f: ComposerFields, r: SendResult): ComposerFields {
  if (!r.ok) return { ...f, phase: { kind: "error", error: r.error } };
  return { text: "", planId: "", phase: { kind: "success", planId: r.planId, title: requestTitle(f.text) } };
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
  // Persist every change; a successful send empties the fields, which removes the key.
  useEffect(() => { writeDraft(ctx.factory, { text, planId }, draftStore()); }, [ctx.factory, text, planId]);
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  async function send() {
    setTouched(true);
    if (inFlight.current || hasPlanRole === false) return;
    if (validateRequest(text) || validatePlanId(planId)) return;
    inFlight.current = true;
    setPhase({ kind: "sending" });
    const r = await sendRequest(ctx.call, ctx.factory, text, planId);
    inFlight.current = false;
    if (!mounted.current) return;
    await finish(r);
  }
  /** Explicit "Discard draft": empties the fields and removes the stored draft. */
  function discard() {
    clearDraft(ctx.factory, draftStore());
    setText("");
    setPlanId("");
    setTouched(false);
    setPhase({ kind: "editing" });
    inputRef.current?.focus();
  }
  async function finish(r: SendResult) {
    const n = settleSend({ text, planId, phase }, r);
    setText(n.text);
    setPlanId(n.planId);
    setTouched(false);
    setPhase(n.phase);
    if (r.ok) {
      clearDraft(ctx.factory, draftStore());
      onAskSent(postAskFlags, queryClient, ctx.factory);
      try { await ctx.onDone(); } catch { /* the next poll refetches */ }
    }
  }
  const sent = phase.kind === "success" ? phase.planId : "";
  const planner = useTaskLive(ctx, sent ? plannerTaskId(sent) : "", { statusHint: "queued" });
  return (
    <NewRequestView factoryId={ctx.factory} call={ctx.call} text={text} planId={planId} phase={phase} hasPlanRole={hasPlanRole} daemon={daemon} touched={touched} planner={sent ? planner : null}
      inputRef={inputRef} onClose={onClose} onDiscard={discard}
      onText={(v) => { setText(v); setTouched(true); setPhase(afterTyping(phase)); }}
      onPlanId={(v) => { setPlanId(v); if (phase.kind === "error") setPhase({ kind: "editing" }); }}
      onSend={() => void send()} />
  );
}
