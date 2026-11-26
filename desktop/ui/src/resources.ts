import type { OverviewResources } from "./overview";

/** How old a first sample may be while the daemon is still "Measuring" rather than "No recent sample". */
const FRESH_MS = 15_000;
const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Share of the whole machine: `0%`, `<1%`, else an integer rounded half-up. */
export function formatCpu(pct: number): string {
  if (pct <= 0) return "0%";
  if (pct < 1) return "<1%";
  return `${Math.round(pct)}%`;
}

/**
 * 1024-based bytes: one decimal under 10, else an integer. Rounds before picking the unit, so
 * 1023.6 MiB shows `1.0 GB`, never `1024 MB`.
 */
export function formatBytes(n: number): string {
  for (let i = 0; i < UNITS.length; i++) {
    const v = n / 1024 ** i;
    const last = i === UNITS.length - 1;
    if (i === 0) {
      const r = Math.round(v);
      if (r < 1024 || last) return `${r} B`;
      continue;
    }
    const one = Math.round(v * 10) / 10;
    if (one < 10) return `${one.toFixed(1)} ${UNITS[i]}`;
    const r = Math.round(v);
    if (r < 1024 || last) return `${r} ${UNITS[i]}`;
  }
  return `${n} B`;
}

export const formatProcesses = (n: number): string => `${n} ${n === 1 ? "process" : "processes"}`;

/** One sidebar Resources line. `aria` names a placeholder value (`…`, `—`) for screen readers. */
export type ResourceRow = { id: "cpu" | "memory" | "workspaces"; label: string; value: string; aria?: string; title?: string };

/**
 * The Resources group's rows; empty hides the group. CPU and Memory show only while the daemon runs
 * (`…` when a fresh first sample exists but no CPU window yet, `—` when the sample is over 15 s old
 * or the daemon has written none); Workspaces whenever it is known.
 */
export function resourceRows(r: OverviewResources | null | undefined, daemon: "running" | "stopped" | "not_installed" | "unknown", now: number = Date.now()): ResourceRow[] {
  if (!r) return [];
  const rows: ResourceRow[] = [];
  if (daemon === "running") {
    if (r.cpu_pct != null && r.mem_bytes != null) {
      rows.push({ id: "cpu", label: "CPU", value: formatCpu(r.cpu_pct), title: r.processes != null ? formatProcesses(r.processes) : undefined });
      rows.push({ id: "memory", label: "Memory", value: formatBytes(r.mem_bytes) });
    } else {
      const at = r.sampled_at ? Date.parse(r.sampled_at) : NaN;
      // Measuring only while a fresh first sample exists; no sample file at all (an older daemon
      // binary, or a sampler that never wrote) reads like a stale one instead of measuring forever.
      const measuring = Number.isFinite(at) && now - at <= FRESH_MS;
      const [value, aria] = measuring ? ["…", "Measuring"] : ["—", "No recent sample"];
      rows.push({ id: "cpu", label: "CPU", value, aria }, { id: "memory", label: "Memory", value, aria });
    }
  }
  if (r.workspaces_bytes != null) rows.push({ id: "workspaces", label: "Workspaces", value: formatBytes(r.workspaces_bytes) });
  return rows;
}
