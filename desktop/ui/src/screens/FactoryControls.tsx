import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { cn } from "@/lib/utils";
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

function DaemonRow({ ctx, daemon }: { ctx: ActionsCtx; daemon: Controls["daemon"] }) {
  const [open, setOpen] = useState(false);
  const install = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const uninstall = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const is = useStore(install.store);
  const us = useStore(uninstall.store);
  useEffect(() => { if (us.status === "success") setOpen(false); }, [us.status]);
  const badge = !daemon.installed ? <Badge tone="warn" dot>Not installed</Badge> : daemon.running ? <Badge tone="ok" dot>Running</Badge> : <Badge tone="warn" dot>Installed, not running</Badge>;
  return (
    <>
      <Row label="Daemon" badge={badge}>
        {daemon.installed
          ? <Button size="sm" variant="destructive-outline" onClick={() => { uninstall.reset(); setOpen(true); }}>Uninstall daemon</Button>
          : <Button size="sm" variant="primary" loading={is.status === "pending"} onClick={() => void install.run(daemonInstallArgv())}>Install daemon</Button>}
      </Row>
      {is.status === "error" && <ErrorLine error={is.error} />}
      {open && <ConfirmDialog title="Uninstall the daemon?" tone="destructive" confirmLabel="Uninstall" state={us} run={() => void uninstall.run(daemonUninstallArgv())} onClose={() => setOpen(false)} />}
    </>
  );
}

function ReasonDialog({ ctx, onClose }: { ctx: ActionsCtx; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const r = useMemo(() => createRunner(ctx.call, ctx.factory, ctx.onDone), [ctx.call, ctx.factory, ctx.onDone]);
  const s = useStore(r.store);
  useEffect(() => { if (s.status === "success") onClose(); }, [s.status, onClose]);
  const invalid = reasonError(reason);
  return (
    <Modal title="Turn the killswitch on?" onClose={onClose}>
      <p className="m-0 text-body text-ink-2">Irreversible and financial effects are denied until you turn it off. Reversible effects still run.</p>
      <label className="flex flex-col gap-1 text-label text-ink">
        Reason
        <textarea
          data-default-focus
          value={reason}
          maxLength={MAX_REASON}
          rows={3}
          onChange={(e) => setReason(e.target.value)}
          className="rounded-md border border-line-strong bg-card p-2 text-body text-ink"
        />
      </label>
      {s.status === "error" && <ErrorLine error={s.error as ActionError} />}
      <div className="flex justify-end gap-2">
        <Button size="sm" onClick={onClose}>No</Button>
        <Button size="sm" variant="destructive" disabled={invalid !== null} loading={s.status === "pending"} onClick={() => void r.run(killswitchOnArgv(reason))}>Turn on</Button>
      </div>
    </Modal>
  );
}

function KillswitchRow({ ctx, on }: { ctx: ActionsCtx; on: boolean }) {
  const [reason, setReason] = useState(false);
  const [approve, setApprove] = useState(false);
  return (
    <>
      <Row label="Killswitch" badge={on ? <Badge tone="bad" dot>On</Badge> : <Badge tone="ok" dot>Off</Badge>}>
        {on
          ? <Button size="sm" variant="primary" onClick={() => setApprove(true)}>Turn off</Button>
          : <Button size="sm" onClick={() => setReason(true)}>Turn on</Button>}
      </Row>
      {reason && <ReasonDialog ctx={ctx} onClose={() => setReason(false)} />}
      {approve && <ApprovalDialog ctx={ctx} item={KILLSWITCH_ITEM} onClose={() => setApprove(false)} />}
    </>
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

/** Pure view: daemon, killswitch and (read-only) max workers. */
export function ControlsView({ ctx, controls, loading, error }: { ctx?: ActionsCtx; controls?: Controls; loading?: boolean; error?: ActionError | null }) {
  return (
    <div className="flex flex-col gap-3">
      {loading && !controls && <p role="status" className="m-0 text-body text-ink-2">Loading controls</p>}
      {error && !controls && <ErrorLine error={error} />}
      {controls && ctx && (
        <>
          <DaemonRow ctx={ctx} daemon={controls.daemon} />
          <KillswitchRow ctx={ctx} on={controls.killswitch} />
          <Row label="Max workers" badge={<Badge tone="neutral">{controls.maxWorkers === null ? "Unknown" : String(controls.maxWorkers)}</Badge>} />
          <p className="m-0 text-caption text-ink-2">Change it in .factory/efk.yaml</p>
        </>
      )}
    </div>
  );
}

/** Pill button (aria-haspopup=dialog) that opens the Controls content in a popover under it. */
export function DaemonStatusButton({ ctx, controls, loading, error, defaultOpen = false }: { ctx?: ActionsCtx; controls?: Controls; loading?: boolean; error?: ActionError | null; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const root = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const id = useId();
  const pill = controls ? daemonPill(controls) : null;
  const tone = pill?.tone ?? "neutral";
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (root.current && !root.current.contains(e.target as Node)) setOpen(false); };
    // Escape is listened for on the document: WebKit (Tauri on macOS) does not focus a button on click,
    // so a key handler on the wrapper never sees the key.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || (e.target as HTMLElement | null)?.closest?.("dialog")) return;
      setOpen(false);
      btn.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);
  return (
    <div
      ref={root}
      className="relative"
    >
      <button
        ref={btn}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
        className={cn("inline-flex h-8 max-w-full cursor-pointer items-center gap-2 rounded-pill border-0 px-3 text-label font-medium focus-visible:outline-2 focus-visible:outline-focus", PILL_TONE[tone])}
      >
        <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-pill bg-current", pill?.label === "Daemon running" && "motion-safe:animate-pulse")} />
        <span className="truncate">{pill ? pill.label : error ? "Daemon unknown" : "Daemon…"}</span>
        {pill?.workers && <><span aria-hidden="true" className="h-4 w-px bg-current opacity-40" /><span className="whitespace-nowrap">{pill.workers}</span></>}
        <ChevronDown aria-hidden="true" className="stroke-icon size-4 shrink-0" />
      </button>
      {open && (
        <div id={id} role="dialog" aria-label="Controls" className="absolute top-full right-0 z-20 mt-2 flex w-80 flex-col gap-3 rounded-lg border border-line bg-card p-4 text-ink shadow-2">
          <h2 className="m-0 text-body font-semibold">Controls</h2>
          <ControlsView ctx={ctx} controls={controls} loading={loading} error={error} />
        </div>
      )}
    </div>
  );
}

/** Live wrapper: reads the controls, refetches after every action and tells the overview. */
export function FactoryControls({ ctx }: { ctx: ActionsCtx }) {
  const q = useQuery({ queryKey: ["controls", ctx.factory], queryFn: () => loadControls(ctx.call, ctx.factory), refetchInterval: 5000 });
  const refetch = q.refetch;
  const inner = useMemo<ActionsCtx>(() => ({ ...ctx, onDone: async () => { await Promise.all([refetch(), ctx.onDone()]); } }), [ctx, refetch]);
  return <DaemonStatusButton ctx={inner} controls={q.data} loading={q.isPending} error={q.error ? normalizeError(q.error) : null} />;
}
