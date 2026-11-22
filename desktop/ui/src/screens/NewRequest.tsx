import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ds/Button";
import { runAction, type ActionError, type Ceiling } from "@/actions";
import type { ShellControls } from "@/components/shell/AppShell";
import { AUTONOMY_PROBE_ARGV, autonomousNote, autonomyVisible, previewAutonomous, type AutonomyProbe, requestTitle, MAX_REQUEST_BYTES, planRoleOf, requestErrorCopy, sendRequest, suggestedId, utf8Bytes, validatePlanId, validateRequest } from "@/request";
import { boardHashFor, healthHash } from "@/routes";
import { cn } from "@/lib/utils";
import { onAskSent, postAskFlags } from "@/postAsk";
import { UpdateEfkButton } from "@/efkUpdate";
import type { ActionsCtx } from "./NeedsYouActions";

export type NewRequestPhase =
  | { kind: "editing" }
  | { kind: "sending" }
  | { kind: "error"; error: ActionError }
  /** Autonomous send, step 2: the human reads `what` and confirms (token from the preview). */
  | { kind: "confirm"; what: string; token: string }
  | { kind: "success"; planId: string; autonomous?: Ceiling; title?: string };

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
  /** Textarea focus state, owned by the stateful composer. */
  focused?: boolean;
  onFocus?: () => void;
  onBlur?: () => void;
  /** Show "Run autonomously" (false when the applied config already self-approves everything). */
  autonomyOption?: boolean;
  autonomous?: boolean;
  onAutonomous?: (v: boolean) => void;
  onConfirm?: () => void;
  onBack?: () => void;
  /** Tauri invoke for the Update efk button. */
  call?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
};

const input = "w-full min-w-0 rounded-md border border-line-strong bg-card px-3 text-body text-ink outline-none focus-visible:outline-2 focus-visible:outline-focus disabled:bg-panel disabled:text-ink-2";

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

/** Inline New request composer (pure): sits under the Inbox header; expands on focus or once there is text. */
export function NewRequestView(p: NewRequestViewProps) {
  const { phase } = p;
  const sending = phase.kind === "sending";
  const done = phase.kind === "success";
  const confirming = phase.kind === "confirm";
  const locked = sending || confirming;
  const ceiling: Ceiling = "reversible"; // the UI never exposes the ceiling; the CLI default and flag are unchanged
  const auto = !!p.autonomyOption && !!p.autonomous;
  const textErr = p.touched ? validateRequest(p.text) : null;
  const idErr = validatePlanId(p.planId);
  const bytes = utf8Bytes(p.text.trim());
  const blocked = p.hasPlanRole === false;
  const canSend = !blocked && !sending && validateRequest(p.text) === null && idErr === null;
  const daemonDown = p.daemon === "stopped" || p.daemon === "not_installed";
  const expanded = !!p.focused || p.text.length > 0 || phase.kind === "error" || confirming || sending;
  return (
    <section aria-label="New request" data-composer="" className="flex min-w-0 flex-col gap-3 rounded-lg border border-line bg-card p-3">
      {blocked && (
        <Note tone="warn" title="This factory has no planner role">
          <span>Add a role with <code className="font-mono">stage: PLAN</code> to efk.yaml (efk init adds <code className="font-mono">planner</code>), then run <code className="font-mono">efk apply</code>.</span>
        </Note>
      )}
      {done && (
        <Note tone="ok" title="Sent">
          <span>{phase.autonomous
            ? `The planner is working on “${phase.title || requestTitle(p.text) || phase.planId}” (${phase.planId}). It will run without approvals up to ${phase.autonomous} once its plan review passes; a blocked review still waits for you.`
            : `The planner is working on “${phase.title || requestTitle(p.text) || phase.planId}” (${phase.planId}). Its draft plan appears in your Inbox for approval.`}</span>
          <a href={boardHashFor(p.factoryId, "planning")} className="w-fit text-ok-ink underline focus-visible:outline-2 focus-visible:outline-focus">View in Pipeline</a>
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
      {done && daemonDown && (
        <Note tone="warn" title="The daemon isn't running">
          <span>The planner won&apos;t start until the daemon runs. <a href={healthHash(p.factoryId)} className="text-warn-ink underline">Open Health</a></span>
        </Note>
      )}
      {phase.kind === "error" && (
        <Note tone="bad" title={`Couldn't send. ${phase.error.code}`}>
          <span>{requestErrorCopy(phase.error)}</span>
          {phase.error.code === "USAGE" && <div><UpdateEfkButton call={p.call} /></div>}
        </Note>
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor="new-request-text" className="text-label font-medium text-ink">New request</label>
        <textarea id="new-request-text" data-default-focus="" rows={expanded ? 5 : 1} className={cn(input, "h-auto py-2", expanded && "animate-in fade-in-0 duration-150 motion-reduce:animate-none")} value={p.text} disabled={locked}
          placeholder="What should the factory build? Include the goal, constraints and how you'll know it works."
          aria-invalid={textErr ? true : undefined} aria-describedby={textErr ? "new-request-text-error new-request-count" : "new-request-count"}
          onFocus={() => p.onFocus?.()} onBlur={() => p.onBlur?.()}
          onChange={(e) => p.onText?.(e.target.value)} />
        {expanded && (
          <div className="flex items-start justify-between gap-2">
            {textErr ? <p id="new-request-text-error" role="alert" className="m-0 text-caption text-bad-ink">{textErr}</p> : <span />}
            <span id="new-request-count" className={cn("shrink-0 text-caption tabular-nums", bytes > MAX_REQUEST_BYTES ? "text-bad-ink" : "text-ink-2")}>{`${fmtKB(bytes)} / 64 KB`}</span>
          </div>
        )}
      </div>
      {expanded && (
        <div className="flex min-w-0 animate-in fade-in-0 flex-col gap-3 duration-150 motion-reduce:animate-none">
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor="new-request-id" className="text-label font-medium text-ink">Plan id <span className="font-normal text-ink-2">(optional)</span></label>
            <input id="new-request-id" className={cn(input, "h-10 font-mono")} value={p.planId} disabled={locked} placeholder={suggestedId(p.text) || "from the request"}
              aria-invalid={idErr ? true : undefined} aria-describedby={idErr ? "new-request-id-error" : undefined} onChange={(e) => p.onPlanId?.(e.target.value)} />
            {idErr && <p id="new-request-id-error" role="alert" className="m-0 text-caption text-bad-ink">{idErr}</p>}
          </div>
          {p.autonomyOption && (
            <label className="flex items-center gap-2 text-label font-medium text-ink" data-autonomy="">
              <input type="checkbox" checked={!!p.autonomous} disabled={locked} onChange={(e) => p.onAutonomous?.(e.target.checked)} />
              Run autonomously
            </label>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="m-0 text-caption text-ink-2">{auto ? autonomousNote(ceiling) : "The planner writes a draft plan. Nothing is built until you approve it in your Inbox."}</p>
            <Button variant="primary" loading={sending} disabled={!canSend && !sending} onClick={p.onSend}>{phase.kind === "error" ? "Try again" : "Send request"}</Button>
          </div>
        </div>
      )}
    </section>
  );
}

/** Stateful inline composer: reads PLAN roles from `config show`, sends `ask --file -` once (double submit is ignored). */
export function NewRequestComposer({ ctx, daemon }: { ctx: ActionsCtx; daemon: ShellControls["daemon"] }) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState("");
  const [planId, setPlanId] = useState("");
  const [touched, setTouched] = useState(false);
  const [phase, setPhase] = useState<NewRequestPhase>({ kind: "editing" });
  const inFlight = useRef(false);
  const cfg = useQuery({ queryKey: ["config-roles", ctx.factory], queryFn: () => runAction(ctx.call, ctx.factory, ["config", "show"]) as Promise<{ roles?: Record<string, { stage?: string }> }>, retry: 0 });
  const hasPlanRole = cfg.isError ? null : planRoleOf(cfg.data?.roles);
  // Probe once on open: hide "Run autonomously" when the applied config already self-approves everything.
  const probe = useQuery({ queryKey: ["autonomy-probe", ctx.factory], queryFn: () => runAction(ctx.call, ctx.factory, AUTONOMY_PROBE_ARGV) as Promise<AutonomyProbe>, retry: 0 });
  const autonomyOption = probe.isError ? false : autonomyVisible(probe.data);
  const [autonomous, setAutonomous] = useState(false);
  const ceiling: Ceiling = "reversible";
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
      const pv = await previewAutonomous(ctx.call, ctx.factory, text, planId, ceiling);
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
    const r = await sendRequest(ctx.call, ctx.factory, text, planId, { ceiling, token });
    inFlight.current = false;
    if (!mounted.current) return;
    await finish(r, ceiling);
  }
  async function finish(r: Awaited<ReturnType<typeof sendRequest>>, auto?: Ceiling) {
    if (r.ok) {
      setPhase({ kind: "success", planId: r.planId, autonomous: auto, title: requestTitle(text) });
      setText("");
      setPlanId("");
      setTouched(false);
      onAskSent(postAskFlags, queryClient, ctx.factory);
      try { await ctx.onDone(); } catch { /* the next poll refetches */ }
    } else setPhase({ kind: "error", error: r.error });
  }
  return (
    <NewRequestView factoryId={ctx.factory} call={ctx.call} text={text} planId={planId} phase={phase} hasPlanRole={hasPlanRole} daemon={daemon} touched={touched}
      autonomyOption={autonomyOption} autonomous={autonomous} onAutonomous={setAutonomous} focused={focused} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      onConfirm={() => void confirm()} onBack={() => setPhase({ kind: "editing" })}
      onText={(v) => { setText(v); setTouched(true); if (phase.kind === "error" || phase.kind === "success") setPhase({ kind: "editing" }); }}
      onPlanId={(v) => { setPlanId(v); if (phase.kind === "error") setPhase({ kind: "editing" }); }}
      onSend={() => void send()} />
  );
}
