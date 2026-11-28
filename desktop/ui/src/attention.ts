import type { Snapshot } from "./notify";
import type { Overview } from "./overview";
import { isUsable, type FactoryRow } from "./factories";
import { parseRoute, resolveRoute } from "./routes";

// Dock badge and attention chime: pure helpers, no React, no Tauri.

/** Off-path buckets that mean "a human has to look": the badge counts them, the chime fires on entry. */
const ATTENTION_BUCKETS = ["needs_you", "blocked"] as const;

function attention(o: Overview): { ids: Set<string>; count: number } {
  const ids = new Set<string>();
  let count = 0;
  for (const b of o.off_path) {
    if (!(ATTENTION_BUCKETS as readonly string[]).includes(b.id)) continue;
    count += b.count;
    for (const i of b.items) ids.add(i.id);
  }
  return { ids, count };
}

/** App-wide badge number: the server counts of needs_you plus blocked, summed over every factory. */
export function attentionTotal(snap: Snapshot): number {
  let n = 0;
  for (const { overview } of snap.values()) n += attention(overview).count;
  return n;
}

/**
 * Factory ids (snapshot order) where something newly needs a human: a visible item id that was in
 * neither needs_you nor blocked before, or a higher combined count (items hidden by the server cap).
 * No previous snapshot, or a factory absent from it, is silent.
 */
export function enteredFactories(prev: Snapshot | undefined, next: Snapshot): string[] {
  if (!prev) return [];
  const out: string[] = [];
  for (const [id, cur] of next) {
    const before = prev.get(id);
    if (!before) continue;
    const a = attention(before.overview);
    const b = attention(cur.overview);
    if (b.count > a.count || [...b.ids].some((x) => !a.ids.has(x))) out.push(id);
  }
  return out;
}

/** The factory the window is showing, or null (All factories, gallery, unknown id). */
export function selectedFactory(hash: string, rows: FactoryRow[], last: string | null): string | null {
  const route = parseRoute(hash);
  if (route.kind === "gallery") return null;
  const r = resolveRoute(route, rows.filter(isUsable), last);
  return r.kind === "factories" ? null : r.id;
}
