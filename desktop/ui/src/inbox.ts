// Pure Inbox model. Every number is read from the overview payload; nothing is recounted (I-1).
import type { BadgeTone } from "@/components/ds/Badge";
import { actionKind } from "@/actions";
import type { Status } from "@/components/ds/status";
import type { ShellControls } from "@/components/shell/AppShell";
import type { Overview, OverviewActivity, OverviewEvidence, OverviewItem, StageId } from "@/overview";
import { ago } from "@/time";

export type DecisionKind = "task" | "plan" | "plan-blocked" | "effect" | "config" | "killswitch" | "improve";

export const KIND_META: Record<DecisionKind, { label: string; tone: BadgeTone }> = {
  task: { label: "Blocked", tone: "bad" },
  plan: { label: "Approve plan", tone: "human" },
  "plan-blocked": { label: "Plan blocked", tone: "warn" },
  effect: { label: "Effect", tone: "warn" },
  config: { label: "Config", tone: "accent" },
  killswitch: { label: "Killswitch", tone: "bad" },
  improve: { label: "Improve", tone: "accent-2" },
};

/** The decision kind of a needs-you item; derived from the existing action kind. */
export const decisionKind = (it: OverviewItem): DecisionKind | null => actionKind(it);

/** needs_you items in payload order, unknown kinds dropped. */
export function decisions(ov: Overview): OverviewItem[] {
  return ov.off_path.find((b) => b.id === "needs_you")?.items.filter((i) => decisionKind(i) !== null) ?? [];
}

export const needsYouCount = (ov: Overview): number => ov.off_path.find((b) => b.id === "needs_you")?.count ?? 0;

/** Keep the selected id across refetches; fall back to the first decision. */
export function keepDecision(items: OverviewItem[], selected: string | null): string | null {
  if (selected && items.some((i) => i.id === selected)) return selected;
  return items[0]?.id ?? null;
}

/** j = +1, k = -1, clamped (no wrap). */
export function nextDecision(items: OverviewItem[], selected: string | null, key: string): string | null {
  const i = items.findIndex((x) => x.id === selected);
  if (key === "j") return items[Math.min(items.length - 1, i + 1)]?.id ?? null;
  if (key === "k") return items[Math.max(0, i - 1)]?.id ?? null;
  return selected;
}

export function isTypingTarget(el: { tagName?: string; isContentEditable?: boolean } | null): boolean {
  if (!el) return false;
  return el.isContentEditable === true || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName ?? "");
}

/** Small stage-strip hint, only when the payload carries the number behind it. */
export function stageHint(ov: Overview, id: StageId): { text: string; warn: boolean } | null {
  const count = ov.stages.find((s) => s.id === id)?.count ?? 0;
  if (id === "verifying") {
    const r = ov.off_path.find((b) => b.id === "retrying")?.count ?? 0;
    return r > 0 ? { text: `${r} retrying`, warn: true } : null;
  }
  if (id === "queued" && ov.metrics.oldest_queued_s != null && count > 0) {
    const since = new Date(Date.parse(ov.generated_at) - ov.metrics.oldest_queued_s * 1000).toISOString();
    return { text: `oldest ${ago(since, ov.generated_at)}`, warn: false };
  }
  if (id === "passed" && count > 0) return { text: "awaiting you", warn: false };
  return null;
}

/** New factory: nothing in any stage and no activity yet. */
export const firstRun = (ov: Overview): boolean => ov.stages.every((s) => s.count === 0) && ov.recent.length === 0;

export const ACTIVITY_FILTERS = ["All", "Released", "Failed", "In progress"] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];
const FILTER_STATUSES: Record<Exclude<ActivityFilter, "All">, string[]> = {
  Released: ["released"],
  Failed: ["verified_fail", "blocked", "blocked_human"],
  "In progress": ["queued", "claimed", "submitted", "verified_pass"],
};
export function filterActivity<T extends { status: string }>(rows: T[], f: ActivityFilter): T[] {
  return f === "All" ? rows : rows.filter((r) => FILTER_STATUSES[f].includes(r.status));
}

/** Local-day groups in payload order. Labels: Today, Yesterday, else e.g. "Mon 16 Nov". */
export function groupByDay<T extends { at: string }>(rows: T[], now: Date): { label: string; rows: T[] }[] {
  const key = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const today = key(now);
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  const yesterday = key(y);
  const out: { label: string; rows: T[] }[] = [];
  for (const r of rows) {
    const d = new Date(r.at);
    const k = key(d);
    const label = k === today ? "Today" : k === yesterday ? "Yesterday" : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).replace(",", "");
    const last = out[out.length - 1];
    if (last && last.label === label) last.rows.push(r);
    else out.push({ label, rows: [r] });
  }
  return out;
}

export const LAST_VISIT_KEY = (factory: string) => `efk.desktop.lastVisit.${factory}`;
type Store = Pick<Storage, "getItem" | "setItem">;
export function readLastVisit(factory: string, store: Store | null): string | null {
  try { return store?.getItem(LAST_VISIT_KEY(factory)) ?? null; } catch { return null; }
}
export function writeLastVisit(factory: string, at: string, store: Store | null): void {
  try { store?.setItem(LAST_VISIT_KEY(factory), at); } catch { /* private mode: unseen dots just won't persist */ }
}
export const isUnseen = (r: { at: string }, lastVisit: string | null): boolean => lastVisit !== null && Date.parse(r.at) > Date.parse(lastVisit);

export const FEED_FILTERS = ["All", "Tasks", "Releases", "Plans", "Effects", "Factory"] as const;
export type FeedFilter = (typeof FEED_FILTERS)[number];
/** A release is a successful merge effect (there is no `released` event type). */
export const isRelease = (a: OverviewActivity): boolean => a.kind === "effect" && a.type === "effect_executed" && a.detail === "git.merge_pr";
const FEED_KIND = { Tasks: "task", Plans: "plan", Effects: "effect", Factory: "factory" } as const;
export function filterFeed(rows: OverviewActivity[], f: FeedFilter): OverviewActivity[] {
  if (f === "All") return rows;
  if (f === "Releases") return rows.filter(isRelease);
  return rows.filter((r) => r.kind === FEED_KIND[f]);
}
