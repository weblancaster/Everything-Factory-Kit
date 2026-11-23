import { useEffect, useId, useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { cn } from "@/lib/utils";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import {
  createRunner, daemonInstallArgv, daemonUninstallArgv, killswitchOnArgv, loadControls, normalizeError, reasonError, MAX_REASON,
  type ActionError, type FactoryControls as Controls, type ItemRef,
} from "@/actions";
import { ApprovalDialog, ConfirmDialog, ErrorLine, Modal, useStore, type ActionsCtx } from "./NeedsYouActions";

const KILLSWITCH_ITEM: ItemRef = { id: "killswitch", kind: "killswitch", title: "release the killswitch" };

function Row({ label, badge, children }: { label: string; badge: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2"><span className="text-body font-medium text-ink">{label}</span>{badge}</div>
      <div className="flex items-center gap-2">{children}</div>
    </div>
  );
}

function DaemonRow({ ctx, daemon, onUninstall }: { ctx: ActionsCtx; daemon: Controls["daemon"]; onUninstall?: () => void }) {
  const install = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const is = useStore(install.store);
  const badge = !daemon.installed ? <Badge tone="warn" dot>Not installed</Badge> : daemon.running ? <Badge tone="ok" dot>Running</Badge> : <Badge tone="warn" dot>Installed, not running</Badge>;
  return (
    <>
      <Row label="Daemon" badge={badge}>
        {daemon.installed
          ? <Button size="sm" variant="destructive-outline" onClick={onUninstall}>Uninstall daemon</Button>
          : <Button size="sm" variant="primary" loading={is.status === "pending"} onClick={() => void install.run(daemonInstallArgv())}>Install daemon</Button>}
      </Row>
      {is.status === "error" && <ErrorLine error={is.error} />}
    </>
  );
}

function UninstallDialog({ ctx, onClose }: { ctx: ActionsCtx; onClose: () => void }) {
  const uninstall = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const us = useStore(uninstall.store);
  useEffect(() => { if (us.status === "success") onClose(); }, [us.status, onClose]);
  return <ConfirmDialog title="Uninstall the daemon?" tone="destructive" confirmLabel="Uninstall" state={us} run={() => void uninstall.run(daemonUninstallArgv())} onClose={onClose} />;
}

function ReasonDialog({ ctx, onClose }: { ctx: ActionsCtx; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const r = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const s = useStore(r.store);
  useEffect(() => { if (s.status === "success") onClose(); }, [s.status, onClose]);
  const invalid = reasonError(reason);
  const id = useId();
  return (
    <Modal title="Turn the killswitch on?" onClose={onClose}>
      <p className="m-0 text-body text-ink-2">Irreversible and financial effects are denied until you turn it off. Reversible effects still run.</p>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id}>Reason</Label>
        <Textarea
          id={id}
          data-default-focus
          value={reason}
          maxLength={MAX_REASON}
          rows={3}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>
      {s.status === "error" && <ErrorLine error={s.error as ActionError} />}
      <div className="flex justify-end gap-2">
        <Button size="sm" onClick={onClose}>No</Button>
        <Button size="sm" variant="destructive" disabled={invalid !== null} loading={s.status === "pending"} onClick={() => void r.run(killswitchOnArgv(reason))}>Turn on</Button>
      </div>
    </Modal>
  );
}

function KillswitchRow({ on, onTurnOn, onTurnOff }: { on: boolean; onTurnOn?: () => void; onTurnOff?: () => void }) {
  return (
    <Row label="Killswitch" badge={on ? <Badge tone="bad" dot>On</Badge> : <Badge tone="ok" dot>Off</Badge>}>
      {on
        ? <Button size="sm" variant="primary" onClick={onTurnOff}>Turn off</Button>
        : <Button size="sm" onClick={onTurnOn}>Turn on</Button>}
    </Row>
  );
}

export type DaemonPill = { label: string; tone: "ok" | "warn" | "bad" | "neutral"; workers: string | null };

/** Header status button: label + tone from daemon, killswitch and max workers. */
export function daemonPill(c: Controls): DaemonPill {
  const workers = c.maxWorkers === null ? null : `${c.maxWorkers} ${c.maxWorkers === 1 ? "worker" : "workers"}`;
  if (c.killswitch) return { label: "Killswitch on", tone: "bad", workers };
  if (!c.daemon.installed) return { label: "Daemon not installed", tone: "neutral", workers };
  if (c.daemon.running) return { label: "Daemon running", tone: "ok", workers };
  return { label: "Daemon stopped", tone: "warn", workers };
}

const PILL_TONE: Record<DaemonPill["tone"], string> = {
  ok: "bg-ok-fill text-ok-ink", warn: "bg-warn-fill text-warn-ink", bad: "bg-bad-fill text-bad-ink", neutral: "bg-panel text-ink border border-line",
};

export type ControlDialog = "uninstall" | "killswitch-on" | "killswitch-off";

/** Pure view: daemon, killswitch and (read-only) max workers. Dialogs are opened through `onOpen` and rendered by the owner. */
export function ControlsView({ ctx, controls, loading, error, onOpen }: { ctx?: ActionsCtx; controls?: Controls; loading?: boolean; error?: ActionError | null; onOpen?: (d: ControlDialog) => void }) {
  return (
    <div className="flex flex-col gap-3">
      {loading && !controls && <p role="status" className="m-0 text-body text-ink-2">Loading controls</p>}
      {error && !controls && <ErrorLine error={error} />}
      {controls && ctx && (
        <>
          <DaemonRow ctx={ctx} daemon={controls.daemon} onUninstall={() => onOpen?.("uninstall")} />
          <KillswitchRow on={controls.killswitch} onTurnOn={() => onOpen?.("killswitch-on")} onTurnOff={() => onOpen?.("killswitch-off")} />
          <Row label="Max workers" badge={<Badge tone="neutral">{controls.maxWorkers === null ? "Unknown" : String(controls.maxWorkers)}</Badge>} />
          <p className="m-0 text-caption text-ink-2">Change it in .factory/efk.yaml</p>
        </>
      )}
    </div>
  );
}

/** Dialogs live outside the popover so closing it never unmounts one that is open. */
export function ControlDialogs({ ctx, open, onClose }: { ctx?: ActionsCtx; open: ControlDialog | null; onClose: () => void }) {
  if (!ctx || !open) return null;
  if (open === "uninstall") return <UninstallDialog ctx={ctx} onClose={onClose} />;
  if (open === "killswitch-on") return <ReasonDialog ctx={ctx} onClose={onClose} />;
  return <ApprovalDialog ctx={ctx} item={KILLSWITCH_ITEM} onClose={onClose} />;
}

/** True when a Radix dismiss event started inside an open native <dialog> (those sit in the top layer, outside the popover). */
const inOpenDialog = (e: { target: EventTarget | null }) => (e.target as HTMLElement | null)?.closest?.("dialog[open]") != null;

/** Pill button that opens the Controls content in a popover under it. */
export function DaemonStatusButton({ ctx, controls, loading, error, defaultOpen = false }: { ctx?: ActionsCtx; controls?: Controls; loading?: boolean; error?: ActionError | null; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [dialog, setDialog] = useState<ControlDialog | null>(null);
  const pill = controls ? daemonPill(controls) : null;
  const tone = pill?.tone ?? "neutral";
  const guard = (e: { target: EventTarget | null; preventDefault: () => void }) => { if (inOpenDialog(e)) e.preventDefault(); };
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn("inline-flex h-8 max-w-full cursor-pointer items-center gap-2 rounded-pill border-0 px-3 text-label font-medium focus-visible:outline-2 focus-visible:outline-focus", PILL_TONE[tone])}
          >
            <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-pill bg-current", pill?.label === "Daemon running" && "motion-safe:animate-pulse")} />
            <span className="truncate">{pill ? pill.label : error ? "Daemon unknown" : "Daemon…"}</span>
            {pill?.workers && <><span aria-hidden="true" className="h-4 w-px bg-current opacity-40" /><span className="whitespace-nowrap">{pill.workers}</span></>}
            <ChevronDown aria-hidden="true" className="stroke-icon size-4 shrink-0" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={8} aria-label="Controls" className="flex w-80 flex-col gap-3 bg-card text-ink shadow-2"
          onEscapeKeyDown={guard} onPointerDownOutside={guard} onFocusOutside={guard} onInteractOutside={guard}>
          <h2 className="m-0 text-body font-semibold">Controls</h2>
          <ControlsView ctx={ctx} controls={controls} loading={loading} error={error} onOpen={setDialog} />
        </PopoverContent>
      </Popover>
      <ControlDialogs ctx={ctx} open={dialog} onClose={() => setDialog(null)} />
    </>
  );
}

/** Live wrapper: reads the controls, refetches after every action and tells the overview. */
export function FactoryControls({ ctx }: { ctx: ActionsCtx }) {
  const q = useQuery({ queryKey: ["controls", ctx.factory], queryFn: () => loadControls(ctx.call, ctx.factory), refetchInterval: 5000 });
  const refetch = q.refetch;
  const inner = useMemo<ActionsCtx>(() => ({ ...ctx, onDone: async () => { await Promise.all([refetch(), ctx.onDone()]); } }), [ctx, refetch]);
  return <DaemonStatusButton ctx={inner} controls={q.data} loading={q.isPending} error={q.error ? normalizeError(q.error) : null} />;
}
