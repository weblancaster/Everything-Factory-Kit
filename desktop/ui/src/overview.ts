import { invoke } from "@tauri-apps/api/core";
import { useQuery, type UseQueryOptions } from "@tanstack/react-query";
import { useState } from "react";

// Mirrors internal/overview (Go) — `efk overview --json`, contract v:1. Go is the source of truth.

export const STAGE_IDS = ["planning", "queued", "building", "verifying", "passed", "released"] as const;
export const OFF_PATH_IDS = ["needs_you", "retrying", "blocked", "cancelled"] as const;
export type StageId = (typeof STAGE_IDS)[number];
export type OffPathId = (typeof OFF_PATH_IDS)[number];

export type OverviewItem = {
  id: string;
  kind: string; // "task" | "plan" | pending kinds (effect, improve, config, killswitch)
  title: string;
  status: string;
  since: string | null;
  blockers?: number; // plan-blocked only: review blocker count
  /** Release checklist on passed-stage tasks; null elsewhere; absent from older binaries. */
  evidence?: OverviewEvidence | null;
  /** Plan this row belongs to (tasks, effects via their task; efk ≥ G1); absent when none or older efk. */
  plan_id?: string;
  /** Off-path task items (needs_you, retrying, blocked; efk ≥ the stage slice): the stage the task was in. Absent when unknown or older efk. */
  stage?: StageId;
  /** plan-stuck (efk ≥ stuck-review): the blocked review task; effect items: the effect's task (efk ≥ the stage slice). Also the error code and the first worker.log line. */
  task_id?: string;
  error_code?: string;
  log_line?: string;
  /** needs_you task waiting on `efk reply` (error_code WORKER_QUESTION; efk ≥ worker-questions): the worker's question, untrusted text shown as plain text. */
  question?: string;
};

/** Merge evidence recorded at gate pass (checked against the local origin/<base>, no fetch). */
export type OverviewEvidence = {
  gates_passed: boolean;
  merges_clean: boolean | null; // null = not checked
  overlaps: string[]; // other passed tasks touching the same files
  base: string | null;
  head_sha: string;
  checked_at: string | null;
};

export type OverviewBucket<Id extends string = StageId | OffPathId> = {
  id: Id;
  count: number;
  task_count: number;
  items: OverviewItem[];
};

export type OverviewSeries = {
  in_flight: number[];
  released: number[];
  pass_rate: (number | null)[];
  throughput: number[];
};

export type OverviewDeltas = {
  in_flight: number;
  released: number;
  pass_rate: number | null;
  throughput: number;
};

export type OverviewMetrics = {
  in_flight: number;
  released_window: number;
  released_total: number;
  pass_rate: number | null;
  throughput_per_hour: number;
  oldest_queued_s: number | null;
  series: OverviewSeries;
  deltas: OverviewDeltas;
  series_days: string[];
};

export type OverviewRecent = {
  id: string;
  title: string;
  status: string;
  plan_id: string;
  at: string;
  pr: number | null;
};

export type OverviewActivityKind = "task" | "plan" | "effect" | "improve" | "factory";

export type OverviewActivity = {
  at: string;
  kind: OverviewActivityKind;
  type: string;
  title: string;
  ref: string;
  detail: string;
  /** Plan of the event (efk ≥ G1); absent when none or older efk. */
  plan_id?: string;
};

/** The daemon's last resource sample (`efk overview` daemon.resources); see docs/reference.md. */
export type OverviewResources = {
  sampled_at: string | null;
  /** Share of the whole machine (all cores = 100); null when the sample is over 15 s old or not yet taken. */
  cpu_pct: number | null;
  mem_bytes: number | null;
  processes: number | null;
  /** Apparent size of <repo>/.worktrees/ (code factories); last walk, any age. */
  workspaces_bytes: number | null;
  workspaces_sampled_at: string | null;
};

export type OverviewDaemon = {
  installed: boolean;
  label: string;
  /** Daemon lock held (efk ≥ daemon-running slice); null = could not be determined; absent from older binaries. */
  running?: boolean | null;
  /** Resource sample (efk ≥ resources slice); absent from older binaries and on Windows. */
  resources?: OverviewResources;
};

/** Plans approved with autonomy: they release on their own. */
export type OverviewAutonomy = { plans: string[] };

export type OverviewCostWindow = {
  usd: number | null;
  priced_runs: number;
  unpriced_runs: number;
  usage_runs: number;
  total_runs: number;
  price_tables: string[];
};

export type OverviewCost = { today: OverviewCostWindow; week: OverviewCostWindow };

export type Overview = {
  v: 1;
  generated_at: string;
  window_days: number;
  stages: OverviewBucket<StageId>[];
  off_path: OverviewBucket<OffPathId>[];
  metrics: OverviewMetrics;
  recent: OverviewRecent[];
  /** Newest-first feed across event kinds (efk ≥ activity slice); absent from older binaries. */
  activity?: OverviewActivity[];
  daemon: OverviewDaemon;
  autonomy?: OverviewAutonomy;
  /** Estimated spend (efk ≥ cost slice); absent from older binaries. */
  cost?: OverviewCost;
  /** Plans referenced by any row's plan_id (efk ≥ G1); title "" when the plan has no `# Title`. */
  plans?: Record<string, OverviewPlanRef>;
};

export type OverviewPlanRef = { title: string; status: string };

/** Error from the Rust `overview` command: efkerr `error_code` (e.g. NOT_A_FACTORY) or a desktop code. */
export type OverviewError = { code: string; message: string; remediation?: string };

export const POLL_MS = 5000;
/** Consecutive failed polls, after a success, before the data is shown as stale. */
export const STALE_AFTER_FAILURES = 2;

export function toOverviewError(raw: unknown): OverviewError {
  if (raw && typeof raw === "object" && typeof (raw as { code?: unknown }).code === "string") {
    const r = raw as { code: string; message?: unknown; remediation?: unknown };
    const out: OverviewError = { code: r.code, message: typeof r.message === "string" ? r.message : "" };
    if (typeof r.remediation === "string" && r.remediation) out.remediation = r.remediation;
    return out;
  }
  return { code: "COMMAND_FAILED", message: raw instanceof Error ? raw.message : String(raw) };
}

export function isOverview(v: unknown): v is Overview {
  if (!v || typeof v !== "object") return false;
  const o = v as Partial<Overview>;
  return o.v === 1 && Array.isArray(o.stages) && Array.isArray(o.off_path) && !!o.metrics && Array.isArray(o.recent);
}

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export async function getOverview(id: string, call: Invoke = invoke): Promise<Overview> {
  let raw: unknown;
  try {
    raw = await call("overview", { id });
  } catch (err) {
    throw toOverviewError(err);
  }
  if (!isOverview(raw)) throw { code: "PARSE_FAILED", message: "Unexpected overview payload" } satisfies OverviewError;
  return raw;
}

/** Counts consecutive failed polls; any success resets it. */
export class FailureStreak {
  count = 0;
  ok(): void {
    this.count = 0;
  }
  fail(): void {
    this.count += 1;
  }
}

export function overviewQueryOptions(id: string, streak: FailureStreak = new FailureStreak(), call?: Invoke) {
  return {
    queryKey: ["overview", id] as const,
    queryFn: async () => {
      try {
        const data = await getOverview(id, call);
        streak.ok();
        return data;
      } catch (err) {
        streak.fail();
        throw err;
      }
    },
    refetchInterval: POLL_MS,
    // Interval refetches pause while document.hidden (TanStack focusManager); one fetch in flight per key.
    refetchIntervalInBackground: false,
    retry: 0,
    // The command is local; don't pause polling when the OS reports offline.
    networkMode: "always",
    enabled: id !== "",
  } satisfies UseQueryOptions<Overview, OverviewError, Overview, readonly ["overview", string]>;
}

/** Stale = we have data from an earlier success and the last N polls in a row failed. */
export function isStale(hasData: boolean, consecutiveFailures: number): boolean {
  return hasData && consecutiveFailures >= STALE_AFTER_FAILURES;
}

export function useOverview(id: string, call?: Invoke) {
  const [streak] = useState(() => new FailureStreak());
  const q = useQuery(overviewQueryOptions(id, streak, call));
  // Re-read on every render: each settled poll re-renders via errorUpdateCount/dataUpdatedAt.
  return { ...q, consecutiveFailures: streak.count, stale: isStale(q.data !== undefined, streak.count) };
}
