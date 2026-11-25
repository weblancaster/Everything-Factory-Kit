// Gate results for the task view: joins gate output (the run's receipt, or the live output while
// `efk verify` runs) with the recorded exit codes or the live gate state. Pure: no React.
import type { TaskLog } from "@/actions";
import type { SourceRow } from "@/config";

export type GateState = "passed" | "failed" | "cached" | "running" | "waiting" | "skipped" | "unknown";
export type GateRow = { name: string; state: GateState; code: number | null; output: string; cachedFrom: string | null };
/** live: verify is running; done: the verdict's codes exist; none: no gate run to show. */
export type GatePhase = "live" | "done" | "none";
/** `task log` gate_live: the running gate and the exit codes of the gates that finished. */
export type LiveGates = NonNullable<TaskLog["gate_live"]>;

const HEADER = /^== gate (\S+)$/;
const CACHED = /^cached \(source run (.+)\)$/m;

export type ParsedGateLog = { order: string[]; sections: Record<string, string> };

/**
 * Splits gate output at the "== gate <name>" line internal/gate writes before each gate. Text before
 * the first header (a tail cut mid-gate) belongs to no gate and is dropped. The output is for display
 * only: states come from exit codes, never from parsing, so a gate that prints a header-like line can
 * at worst mis-split text.
 */
export function parseGateLog(log: string): ParsedGateLog {
  const out: ParsedGateLog = { order: [], sections: {} };
  let cur: string | null = null;
  for (const line of log.split("\n")) {
    const head = line.match(HEADER);
    if (head) {
      cur = head[1];
      if (!(cur in out.sections)) out.order.push(cur);
      out.sections[cur] = "";
      continue;
    }
    if (cur !== null) out.sections[cur] += out.sections[cur] === "" ? line : `\n${line}`;
  }
  for (const k of Object.keys(out.sections)) out.sections[k] = out.sections[k].replace(/\n+$/, "");
  return out;
}

/** Configured gate names from `config show --sources` rows (`gates.commands.<name>`), sorted like internal/gate runs them. */
export const gateNamesFrom = (rows: SourceRow[] | null | undefined): string[] =>
  (rows ?? []).filter((r) => r.key.startsWith("gates.commands.")).map((r) => r.key.slice("gates.commands.".length)).sort();

/**
 * One row per gate, in run order. done: from the verdict's codes (plus gates seen in the receipt).
 * live: from `live` (gate_live; null before verify writes it: every gate waits).
 */
export function gateRows(p: { phase: GatePhase; configured: string[]; codes?: Record<string, number> | null; cached?: Record<string, string> | null; log?: string | null; live?: LiveGates | null }): GateRow[] {
  const parsed = parseGateLog(p.log ?? "");
  const live = p.phase === "live" ? (p.live ?? { codes: {} }) : null;
  const seen = live ? [...Object.keys(live.codes), ...(live.current ? [live.current] : [])] : [...Object.keys(p.codes ?? {}), ...parsed.order];
  const names = [...new Set([...p.configured, ...seen])].sort();
  return names.map((name) => {
    const output = parsed.sections[name] ?? "";
    const cachedFrom = p.cached?.[name] ?? output.match(CACHED)?.[1] ?? null;
    const recorded = live ? live.codes[name] : p.phase === "done" ? p.codes?.[name] : undefined;
    if (recorded !== undefined) return { name, state: cachedFrom ? "cached" : recorded === 0 ? "passed" : "failed", code: recorded, output, cachedFrom };
    if (p.phase === "done") return { name, state: "skipped", code: null, output, cachedFrom };
    if (live) return { name, state: name === live.current ? "running" : "waiting", code: null, output, cachedFrom };
    return { name, state: "unknown", code: null, output, cachedFrom };
  });
}

export type GateSummary = { total: number; finished: number; failed: string[]; running: string | null };

export function gateSummary(rows: GateRow[]): GateSummary {
  return {
    total: rows.filter((r) => r.state !== "skipped").length,
    finished: rows.filter((r) => r.state === "passed" || r.state === "failed" || r.state === "cached").length,
    failed: rows.filter((r) => r.state === "failed").map((r) => r.name),
    running: rows.find((r) => r.state === "running")?.name ?? null,
  };
}
