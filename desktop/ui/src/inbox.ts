// Pure Inbox model. Every number is read from the overview payload; nothing is recounted (I-1).
import type { BadgeTone } from "@/components/ds/Badge";
import { actionKind } from "@/actions";
import type { Overview, OverviewItem } from "@/overview";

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
