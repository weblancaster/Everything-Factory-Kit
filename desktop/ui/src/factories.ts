import { invoke } from "@tauri-apps/api/core";
import { FailureStreak, isStale, overviewQueryOptions, toOverviewError, type Overview, type OverviewError } from "./overview";

/** One row of `efk factories --json` (internal/cli/factories.go). `running` = daemon lock held. */
export type FactoryRow = { id: string; name: string; root?: string; valid: boolean; missing: boolean; running?: boolean };

export const isUsable = (r: FactoryRow) => r.valid && !r.missing;
export const factoryName = (r: { id: string; name?: string }) => r.name || r.id;

/** All-factories list polls every 15 s (the Overview screen polls its one factory every 5 s). */
export const LIST_POLL_MS = 15000;

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export async function getFactories(call: Invoke = invoke): Promise<FactoryRow[]> {
  let raw: unknown;
  try {
    raw = await call("factories");
  } catch (err) {
    throw toOverviewError(err);
  }
  const rows = (raw as { factories?: unknown })?.factories;
  if (!Array.isArray(rows)) throw { code: "PARSE_FAILED", message: "Unexpected factories payload" } satisfies OverviewError;
  return rows.filter((r): r is FactoryRow => !!r && typeof r === "object" && typeof (r as FactoryRow).id === "string");
}

export function factoriesQueryOptions(call?: Invoke) {
  return {
    queryKey: ["factories"] as const,
    queryFn: () => getFactories(call),
    refetchInterval: LIST_POLL_MS,
    refetchIntervalInBackground: false,
    retry: 0,
    networkMode: "always" as const,
  };
}

/** Overview query for one list row: same key as the Overview screen (shared cache, one fetch in flight per key), slower poll. */
export function listOverviewOptions(id: string, streak: FailureStreak, call?: Parameters<typeof overviewQueryOptions>[2]) {
  return { ...overviewQueryOptions(id, streak, call), refetchInterval: LIST_POLL_MS };
}

export type DaemonState = "running" | "installed" | "not_installed" | "checking" | "unknown";
export type RowKind = "ok" | "loading" | "error" | "stale" | "invalid" | "missing";

export type FactoryRowModel = {
  id: string;
  name: string;
  root: string;
  kind: RowKind;
  inFlight: number | null;
  needsYou: number | null;
  released: number | null;
  daemon: DaemonState | null;
  errorCode?: string;
};

export type RowQuery = { data?: Overview; error?: OverviewError | null; failures: number };

export function toRowModel(row: FactoryRow, q: RowQuery): FactoryRowModel {
  const base = { id: row.id, name: factoryName(row), root: row.root ?? "", inFlight: null, needsYou: null, released: null };
  if (row.missing) return { ...base, kind: "missing", daemon: null };
  if (!row.valid) return { ...base, kind: "invalid", daemon: null };
  const d = q.data;
  const daemon: DaemonState = row.running ? "running" : d ? (d.daemon.installed ? "installed" : "not_installed") : q.error ? "unknown" : "checking";
  if (!d) return q.error ? { ...base, kind: "error", daemon, errorCode: q.error.code } : { ...base, kind: "loading", daemon };
  const counts = {
    inFlight: d.metrics.in_flight,
    needsYou: d.off_path.find((b) => b.id === "needs_you")?.count ?? 0,
    released: d.metrics.released_window,
  };
  if (q.error && isStale(true, q.failures)) return { ...base, ...counts, kind: "stale", daemon, errorCode: q.error.code };
  return { ...base, ...counts, kind: "ok", daemon };
}
