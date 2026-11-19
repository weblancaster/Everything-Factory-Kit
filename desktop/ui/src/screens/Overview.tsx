// Shared stage labels and formatters. The combined Overview screen was replaced by Inbox / Activity / Health.
import type { StageTone } from "@/components/ds/StageRow";
import type { StageId } from "@/overview";
import { ago, recentStatus } from "@/time";

export { ago, recentStatus };

export const STAGE_META: Record<StageId, { label: string; sub: string; tone: StageTone }> = {
  planning: { label: "Planning", sub: "draft, in review", tone: "muted" },
  queued: { label: "Queued", sub: "approved, waiting", tone: "default" },
  building: { label: "Building", sub: "worker claimed", tone: "running" },
  verifying: { label: "Verifying", sub: "gates running", tone: "running" },
  passed: { label: "Passed", sub: "awaiting release", tone: "default" },
  released: { label: "Released (7d)", sub: "merged in the last 7 days", tone: "ok" },
};

const count = new Intl.NumberFormat("en-US");
export const fmtCount = (n: number) => count.format(n);
