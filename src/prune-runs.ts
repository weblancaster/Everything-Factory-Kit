import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config";
import { fpath, type Ctx } from "./ctx";
import { readEvents } from "./events";
import { replay } from "./replay";

export function pruneRuns(dir: string, o: { olderThanDays: number; keep: Set<string>; dryRun?: boolean }): string[] {
  if (!existsSync(dir)) return [];
  const cutoff = Date.now() - o.olderThanDays * 864e5;
  const removed: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (o.keep.has(name) || !st.isDirectory() || st.mtimeMs >= cutoff) continue;
    if (!o.dryRun) rmSync(p, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

const DONE = new Set(["released", "cancelled"]);

/** Prune .factory/runs older than days (default runs.retention_days); runs of unfinished tasks are always kept. */
export function pruneRunsForCtx(ctx: Ctx, o: { days?: number; dryRun?: boolean } = {}): string[] {
  const days = o.days ?? loadConfig(ctx).runs.retention_days;
  if (days <= 0) return [];
  const keep = new Set<string>();
  for (const t of Object.values(replay(readEvents(ctx)).tasks)) if (t.run_id && !DONE.has(t.status)) keep.add(t.run_id);
  return pruneRuns(fpath(ctx, "runs"), { olderThanDays: days, keep, dryRun: o.dryRun });
}
