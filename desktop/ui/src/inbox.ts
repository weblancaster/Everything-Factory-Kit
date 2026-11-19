// Pure Inbox model. Every number is read from the overview payload; nothing is recounted (I-1).
import type { BadgeTone } from "@/components/ds/Badge";
import { actionKind } from "@/actions";
import type { Overview, OverviewItem, StageId } from "@/overview";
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
