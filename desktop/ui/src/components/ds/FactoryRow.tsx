import { ChevronRight, Factory, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge, type BadgeTone } from "./Badge";

export type FactoryDaemon = "running" | "installed" | "not_installed" | "checking" | "unknown";
export type FactoryRowKind = "ok" | "loading" | "error" | "stale" | "invalid" | "missing";

export type FactoryRowProps = {
  id: string;
  name: string;
  root: string;
  kind: FactoryRowKind;
  inFlight: number | null;
  needsYou: number | null;
  released: number | null;
  daemon: FactoryDaemon | null;
  errorCode?: string;
  onOpen?: () => void;
  className?: string;
};

export const DAEMON_COPY: Record<FactoryDaemon, { label: string; tone: BadgeTone }> = {
  running: { label: "Daemon running", tone: "ok" },
  installed: { label: "Installed · stopped", tone: "pending" },
  not_installed: { label: "Not installed", tone: "warn" },
  checking: { label: "Checking…", tone: "neutral" },
  unknown: { label: "Daemon unknown", tone: "neutral" },
};

export const REASON_COPY = {
  invalid: "Not a factory — run `efk init` in this folder",
  missing: "Folder missing — re-register it",
} as const;

const num = new Intl.NumberFormat("en-US");
const fmt = (n: number | null) => (n === null ? "–" : num.format(n));

function Stat({ label, value, human }: { label: string; value: number | null; human?: boolean }) {
  return (
    <span className="flex min-w-0 flex-col items-end">
      <span className={cn("max-w-full truncate text-heading font-semibold tabular-nums leading-tight", human && value ? "text-human-ink" : "text-ink")}>{fmt(value)}</span>
      <span className="truncate text-caption text-ink-2">{label}</span>
    </span>
  );
}

/** Status line under the name: reason, error, stale or daemon state. */
function statusLine(p: FactoryRowProps) {
  if (p.kind === "invalid" || p.kind === "missing") return <span className="text-label text-bad-ink">{REASON_COPY[p.kind]}</span>;
  if (p.kind === "error") return <span className="text-label text-bad-ink">{`Couldn't read: ${p.errorCode ?? "COMMAND_FAILED"}`}</span>;
  return null;
}

/** Accessible name for the row button: name + every number + daemon state. */
export function factoryRowLabel(p: FactoryRowProps): string {
  const parts = [p.name];
  if (p.kind === "loading") parts.push("loading");
  else if (p.kind === "error") parts.push(`couldn't read: ${p.errorCode ?? "COMMAND_FAILED"}`);
  else {
    parts.push(`${fmt(p.inFlight)} in flight`, `${fmt(p.needsYou)} need you`, `${fmt(p.released)} released in 7 days`);
    if (p.kind === "stale") parts.push(`stale: ${p.errorCode ?? ""}`.trim());
  }
  if (p.daemon) parts.push(DAEMON_COPY[p.daemon].label.toLowerCase());
  return parts.join(", ");
}

/** One registry row on All factories. Usable rows are buttons; invalid/missing rows are static with a reason. */
export function FactoryRow(p: FactoryRowProps) {
  const unusable = p.kind === "invalid" || p.kind === "missing";
  const descId = `factory-root-${encodeURIComponent(p.id)}`;
  const body = (
    <>
      <span className={cn("inline-flex size-10 shrink-0 items-center justify-center rounded-md", unusable ? "bg-bad-fill text-bad-ink" : "bg-panel text-ink")}>
        {unusable ? <TriangleAlert aria-hidden="true" className="stroke-icon size-4" /> : <Factory aria-hidden="true" className="stroke-icon size-4" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
        <span title={p.name} className="truncate text-body font-semibold text-ink">{p.name}</span>
        <span id={descId} title={p.root} className="truncate font-mono text-caption text-ink-2">{p.root || p.id}</span>
        <span aria-live="polite" className="flex min-w-0 flex-wrap items-center gap-2">
          {statusLine(p)}
          {p.kind === "stale" && <Badge tone="warn" dot>{`Stale · ${p.errorCode ?? ""}`}</Badge>}
          {p.daemon && !unusable && <Badge tone={DAEMON_COPY[p.daemon].tone} dot={p.daemon !== "checking"}>{DAEMON_COPY[p.daemon].label}</Badge>}
        </span>
      </span>
      {!unusable && (
        <span aria-busy={p.kind === "loading" ? true : undefined} className="hidden min-w-0 max-w-1/2 shrink items-center gap-6 overflow-hidden sm:flex">
          <Stat label="In flight" value={p.inFlight} />
          <Stat label="Needs you" value={p.needsYou} human />
          <Stat label="Released (7d)" value={p.released} />
        </span>
      )}
      {!unusable && <ChevronRight aria-hidden="true" className="stroke-icon size-4 shrink-0 text-ink-2" />}
    </>
  );
  const shell = "flex w-full min-w-0 overflow-hidden items-center gap-4 rounded-lg border border-line bg-card px-4 py-3";
  return (
    <li data-factory-row={p.id} data-kind={p.kind} className={cn("min-w-0 list-none", p.className)}>
      {unusable || !p.onOpen ? (
        <div aria-describedby={descId} className={cn(shell, unusable && "bg-panel")}>{body}</div>
      ) : (
        <button
          type="button"
          onClick={p.onOpen}
          aria-label={factoryRowLabel(p)}
          aria-describedby={descId}
          className={cn(shell, "cursor-pointer text-ink transition-colors duration-150 ease-out hover:bg-panel focus-visible:outline-2 focus-visible:outline-focus")}
        >
          {body}
        </button>
      )}
    </li>
  );
}
