// Live data for one task's view: `task show` (polled while the task can change without you), the log
// of the run in progress (polled while it runs), other runs' logs once, configured gate names, and a
// ticking clock.
import { useEffect, useRef, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { normalizeError, runAction, taskLogArgv, taskShowArgv, type ActionError, type TaskLog, type TaskShow } from "@/actions";
import { sourcesArgv, type SourceRow } from "@/config";
import { gateNamesFrom } from "@/gates";
import type { ActionsCtx } from "../NeedsYouActions";
import type { Load } from "../TaskActions";

/** Everything the task view renders; `staticTaskLive` builds one for previews and tests. */
export type TaskLive = {
  show: Load<TaskShow>;
  /** Logs by run id: the current run always, earlier runs once expanded. */
  logs: Record<string, Load<TaskLog>>;
  /** Configured gate names ([] while unknown). */
  gates: string[];
  /** RFC 3339 clock for running durations. */
  now: string;
  /** The last refresh of `task show` failed; `show` still holds the last good read. */
  refreshError: ActionError | null;
  onExpandRun: (runId: string) => void;
  /** Re-read `task show` now (after an action). */
  reload: () => void;
};

/** Statuses a task leaves without you (verified_pass: an autonomous release): poll `task show` while in one. */
export const MOVING = new Set(["queued", "claimed", "submitted", "verified_fail", "verified_pass"]);
/** Statuses with a run in progress: its log is polled too, and durations tick. */
export const RUNNING = new Set(["claimed", "submitted"]);
export const LIVE_MS = 3000;

/** The run stopped running (verdict, block, cancel): its log is read once more, for the receipt and the final log. */
export const leftRunning = (prev: string, next: string) => RUNNING.has(prev) && !RUNNING.has(next);

/** Poll interval after a read that took `ms`: 3 s, slowed so reads stay under a tenth of the time, at most 30 s. */
export const pollEvery = (ms: number) => Math.min(30_000, Math.max(LIVE_MS, Math.round(ms * 10)));

/** A query as a Load that keeps the last good data through a failed refresh. */
export function liveLoad<T>(q: { error: unknown; data?: T }): Load<T> {
  if (q.data !== undefined) return { status: "ready", data: q.data };
  return q.error ? { status: "error", error: normalizeError(q.error) } : { status: "loading" };
}

/** The error of a failed refresh that left earlier data in place, else null. */
export const refreshErrorOf = (q: { error: unknown; data?: unknown }): ActionError | null => (q.error && q.data !== undefined ? normalizeError(q.error) : null);

/** A fixed TaskLive (previews, tests): no polling, a frozen clock. */
export function taskLiveOf(show: Load<TaskShow>, logs: Record<string, Load<TaskLog>> = {}, gates: string[] = [], now = "2026-11-17T20:13:00Z", refreshError: ActionError | null = null): TaskLive {
  return { show, logs, gates, now, refreshError, onExpandRun: () => {}, reload: () => {} };
}

export function staticTaskLive(show: TaskShow, logs: Record<string, TaskLog> = {}, gates: string[] = [], now?: string): TaskLive {
  const ready = Object.fromEntries(Object.entries(logs).map(([k, v]) => [k, { status: "ready", data: v } as const]));
  return taskLiveOf({ status: "ready", data: show }, ready, gates, now);
}

/** The current time, re-read every second while `active`. */
export function useNow(active: boolean): string {
  const [now, setNow] = useState(() => new Date().toISOString());
  useEffect(() => {
    if (!active) return;
    setNow(new Date().toISOString());
    const id = setInterval(() => setNow(new Date().toISOString()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** Wraps a read so `cost.current` holds how long the last one took (ms). */
export function useTimed() {
  const cost = useRef(0);
  const timed = async <T,>(read: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    try {
      return await read();
    } finally {
      cost.current = performance.now() - t0;
    }
  };
  return { cost, timed };
}

export function useTaskLive(ctx: ActionsCtx, taskId: string, opts: { enabled?: boolean; statusHint?: string } = {}): TaskLive {
  const enabled = (opts.enabled ?? true) && taskId !== "";
  const { cost, timed } = useTimed();
  const logTime = useTimed();
  const show = useQuery({
    queryKey: ["task-show", ctx.factory, taskId],
    queryFn: () => timed(() => runAction(ctx.call, ctx.factory, taskShowArgv(taskId)) as Promise<TaskShow>),
    enabled,
    retry: 0,
    refetchInterval: (q) => (MOVING.has(q.state.data?.status ?? opts.statusHint ?? "") ? pollEvery(cost.current) : false),
  });
  const status = show.data?.status ?? opts.statusHint ?? "";
  // Queued again after a failed attempt: every run is an earlier attempt, read only when opened.
  const current = status === "queued" ? undefined : show.data?.runs.at(-1)?.run_id;
  const polled = RUNNING.has(status) ? current : undefined;
  const [expanded, setExpanded] = useState<string[]>([]);
  useEffect(() => setExpanded([]), [taskId]);
  const runIds = [...new Set([current, ...expanded].filter((r): r is string => !!r))];
  const logs = useQueries({
    queries: runIds.map((r) => ({
      queryKey: ["task-log", ctx.factory, taskId, r],
      queryFn: () => logTime.timed(() => runAction(ctx.call, ctx.factory, taskLogArgv(taskId, r)) as Promise<TaskLog>),
      enabled,
      retry: 0,
      refetchInterval: r === polled ? pollEvery(logTime.cost.current) : (false as const),
    })),
  });
  const seen = useRef(status);
  useEffect(() => {
    if (leftRunning(seen.current, status) && current) void logs[0]?.refetch();
    seen.current = status;
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps
  const sources = useQuery({
    queryKey: ["config-sources", ctx.factory],
    queryFn: () => runAction(ctx.call, ctx.factory, sourcesArgv()) as Promise<SourceRow[]>,
    enabled,
    retry: 0,
    staleTime: 60_000,
  });
  const now = useNow(enabled && (status === "queued" || RUNNING.has(status)));
  return {
    show: liveLoad(show),
    logs: Object.fromEntries(runIds.map((r, i) => [r, liveLoad(logs[i])])),
    gates: gateNamesFrom(Array.isArray(sources.data) ? sources.data : []),
    now,
    refreshError: refreshErrorOf(show),
    onExpandRun: (r) => setExpanded((e) => (e.includes(r) ? e : [...e, r])),
    reload: () => void show.refetch(),
  };
}
