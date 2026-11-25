// AI Elements "Test Results" pattern on Trace: one line per gate with its state; a failed or
// running gate opens to its output.
import { Circle, CircleCheck, CircleDashed, CircleMinus, CircleX, History } from "lucide-react";
import type { ReactNode } from "react";
import { Spinner } from "@/components/ds/Spinner";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle, type TraceStatus } from "@/components/ui/trace";
import { gateSummary, type GateRow, type GateState } from "@/gates";

const ICON: Record<GateState, ReactNode> = {
  passed: <CircleCheck className="stroke-icon text-ok-ink" />,
  failed: <CircleX className="stroke-icon" />,
  cached: <History className="stroke-icon text-ok-ink" />,
  running: <Spinner size="sm" decorative />,
  waiting: <Circle className="stroke-icon" />,
  skipped: <CircleMinus className="stroke-icon" />,
  unknown: <CircleDashed className="stroke-icon" />,
};
const LINE: Record<GateState, TraceStatus | undefined> = { passed: undefined, failed: "error", cached: undefined, running: "running", waiting: "pending", skipped: "pending", unknown: undefined };
const WORD: Record<GateState, string> = { passed: "passed", failed: "failed", cached: "cached", running: "running", waiting: "waiting", skipped: "skipped", unknown: "finished" };

function describe(r: GateRow): string {
  if (r.state === "cached") return r.cachedFrom ? `cached from ${r.cachedFrom}` : "cached";
  if (r.state === "failed") return r.code === -1 ? "timed out or stopped" : `exit ${r.code}`;
  if (r.state === "skipped") return "skipped: the base already fails";
  return WORD[r.state];
}

/** "3 of 5 gates · test running" / "5 gates passed" / "2 of 5 failed: lint, test". */
export function gateHeadline(rows: GateRow[]): string {
  const s = gateSummary(rows);
  const skipped = rows.filter((r) => r.state === "skipped").length;
  if (s.total === 0) return skipped ? `${skipped} skipped` : "No gates configured";
  const head = s.failed.length
    ? `${s.failed.length} of ${s.total} failed: ${s.failed.join(", ")}`
    : s.running
      ? `${s.finished} of ${s.total} gates · ${s.running} running`
      : s.finished === s.total
        ? `${s.total} ${s.total === 1 ? "gate" : "gates"} passed`
        : `${s.finished} of ${s.total} gates`;
  return skipped ? `${head} · ${skipped} skipped` : head;
}

export function GateResults({ rows, truncated }: { rows: GateRow[]; truncated?: boolean }) {
  if (rows.length === 0) return <p className="m-0 text-label text-ink-2">No gates configured.</p>;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p aria-live="polite" className="m-0 text-caption text-ink-2">{[gateHeadline(rows), truncated ? "early output cut" : ""].filter(Boolean).join(" · ")}</p>
      <Trace aria-label="Gates">
        {rows.map((r) => {
          const line = (
            <TraceLine status={LINE[r.state]}>
              <TraceIcon>{ICON[r.state]}</TraceIcon>
              <TraceTitle className="font-mono">{r.name}</TraceTitle>
              <TraceDescription>{describe(r)}</TraceDescription>
            </TraceLine>
          );
          if (r.output === "") return <div key={r.name}>{line}</div>;
          return (
            <TraceCollapsible key={r.name} defaultOpen={r.state === "failed" || r.state === "running"}>
              <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                <pre tabIndex={0} aria-label={`${r.name} gate output`} className="m-0 max-h-64 overflow-auto rounded-md bg-panel p-2 font-mono text-caption whitespace-pre-wrap break-words text-ink">
                  {r.output}
                </pre>
              </TraceCollapsibleContent>
            </TraceCollapsible>
          );
        })}
      </Trace>
    </div>
  );
}
