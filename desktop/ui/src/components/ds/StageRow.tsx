import { Spinner } from "./Spinner";
import { cn } from "@/lib/utils";

export type StageTone = "default" | "muted" | "running" | "ok";
export type StageItem = { id: string; kind: string; title: string; status?: string };

/** Task statuses that mean work is running right now (worker building or gates verifying). */
export const RUNNING_STATUSES = new Set(["claimed", "submitted"]);
export const isRunning = (status?: string) => !!status && RUNNING_STATUSES.has(status);

const TONE: Record<StageTone, string> = {
  default: "bg-card",
  muted: "bg-canvas",
  running: "bg-running-fill",
  ok: "bg-ok-fill",
};
const LABEL_INK: Record<StageTone, string> = { default: "text-ink", muted: "text-ink", running: "text-running-ink", ok: "text-ok-ink" };

export type StageRowProps = {
  id: string;
  label: string;
  sublabel: string;
  count: number;
  items: StageItem[];
  tone?: StageTone;
  /** P2c hook point. Without it the row is static (no button, no focus stop). */
  onSelect?: () => void;
  className?: string;
};

const fmt = new Intl.NumberFormat("en-US");

/** Pipeline lane: label + sublabel, count, first 2 item chips, "+N more". Spinner only on running lanes with items. */
export function StageRow({ id, label, sublabel, count, items, tone = "default", onSelect, className }: StageRowProps) {
  const shown = items.slice(0, 2);
  const more = count - shown.length;
  const name = `${label}, ${fmt.format(count)} items`;
  const body = (
    <>
      <span className="flex w-32 min-w-0 shrink-0 flex-col">
        <span className={cn("flex min-w-0 items-center gap-1.5 text-body font-semibold", LABEL_INK[tone])}>
          {tone === "running" && count > 0 && <Spinner size="sm" decorative />}
          <span title={label} className="truncate">{label}</span>
        </span>
        <span title={sublabel} className="truncate text-caption text-ink-2">{sublabel}</span>
      </span>
      <span data-count className="min-w-12 shrink-0 text-right text-title leading-tight font-medium tracking-tight text-ink tabular-nums">{fmt.format(count)}</span>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {count === 0 ? (
          <span className="text-label text-ink-2">No items</span>
        ) : (
          shown.map((it) => (
            <span key={it.id} data-chip data-running={isRunning(it.status) || undefined} className="flex min-w-0 flex-1 flex-col rounded-md bg-panel px-2.5 py-1">
              <span className="flex min-w-0 items-center gap-1 text-running-ink">
                {isRunning(it.status) && <Spinner size="sm" decorative />}
                <span title={it.kind === "task" ? it.id : it.kind} className="truncate font-mono text-caption text-ink-2">{it.kind === "task" ? it.id : it.kind}</span>
              </span>
              <span title={it.title} className="truncate text-label text-ink">{it.title || it.id}</span>
            </span>
          ))
        )}
      </span>
      <span className="shrink-0 text-right text-caption whitespace-nowrap text-ink-2 tabular-nums">{more > 0 ? `+${fmt.format(more)} more` : ""}</span>
    </>
  );
  const cls = cn("flex w-full min-w-0 items-center gap-4 rounded-lg px-4 py-3 text-left", TONE[tone], className);
  return (
    <li data-stage={id} className="list-none">
      {onSelect ? (
        <button type="button" aria-label={name} onClick={onSelect} className={cn(cls, "transition-colors duration-150 hover:bg-canvas focus-visible:outline-2 focus-visible:outline-focus")}>{body}</button>
      ) : (
        <div role="group" aria-label={name} className={cls}>{body}</div>
      )}
    </li>
  );
}
