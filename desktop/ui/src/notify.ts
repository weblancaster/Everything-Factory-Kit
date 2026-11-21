import type { Overview, OverviewBucket, OverviewItem } from "./overview";
import { STAGE_META } from "./screens/Overview";

// Pure transition detection for desktop notifications: no React, no Tauri.

export type TaskTransition = { kind: "task"; factory: string; taskId: string; title: string; from: string; to: string };
export type SummaryTransition = { kind: "summary"; factory: string; count: number };
export type Transition = TaskTransition | SummaryTransition;
export type Snapshot = Map<string, { name: string; overview: Overview }>;

const OFF_PATH_LABEL: Record<string, string> = {
  needs_you: "Needs you",
  retrying: "Retrying",
  blocked: "Blocked",
  cancelled: "Cancelled",
};
const MAX_TASK_TRANSITIONS = 3;

type AnyBucket = OverviewBucket<string>;

/** Board order: stages, then off-path buckets. */
function buckets(o: Overview): AnyBucket[] {
  return [...o.stages, ...o.off_path];
}

function label(id: string): string {
  return (STAGE_META as Record<string, { label: string }>)[id]?.label ?? OFF_PATH_LABEL[id] ?? id;
}

const taskItems = (b: AnyBucket): OverviewItem[] => b.items.filter((i) => i.kind === "task");

/**
 * A bucket has hidden tasks when task_count exceeds the visible task items. The server caps items
 * across ALL kinds, so compare against task-kind items only, never items.length.
 * Limitation: in a factory with hidden tasks, a move between hidden tails is not notified.
 */
function hasHiddenTasks(b: AnyBucket): boolean {
  return b.task_count > taskItems(b).length;
}

function factoryTransitions(factory: string, prev: Overview, next: Overview): TaskTransition[] {
  const prevBucket = new Map<string, string>();
  for (const b of buckets(prev)) for (const i of taskItems(b)) if (!prevBucket.has(i.id)) prevBucket.set(i.id, b.id);
  const truncated = buckets(prev).some(hasHiddenTasks);
  const out: TaskTransition[] = [];
  const seen = new Set<string>();
  for (const b of buckets(next)) {
    for (const i of taskItems(b)) {
      if (seen.has(i.id)) continue;
      seen.add(i.id);
      const from = prevBucket.get(i.id);
      if (from === undefined) {
        if (truncated) out.push({ kind: "task", factory, taskId: i.id, title: i.title, from: "", to: label(b.id) });
      } else if (from !== b.id) {
        out.push({ kind: "task", factory, taskId: i.id, title: i.title, from: label(from), to: label(b.id) });
      }
    }
  }
  return out;
}

export function diffSnapshots(prev: Snapshot | undefined, next: Snapshot): Transition[] {
  if (!prev) return [];
  const out: Transition[] = [];
  const entries = [...next.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name));
  for (const [id, cur] of entries) {
    const before = prev.get(id);
    if (!before || !cur.overview || !before.overview) continue;
    const ts = factoryTransitions(cur.name, before.overview, cur.overview);
    if (ts.length > MAX_TASK_TRANSITIONS) out.push({ kind: "summary", factory: cur.name, count: ts.length });
    else out.push(...ts);
  }
  return out;
}

export function toNotification(t: Transition): { title: string; body: string } {
  if (t.kind === "summary") return { title: t.factory, body: `${t.count} tasks changed state` };
  return { title: t.title, body: t.from === "" ? `→ ${t.to}` : `${t.from} → ${t.to}` };
}
