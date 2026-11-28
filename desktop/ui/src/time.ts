// Pure display helpers shared by Overview and Inbox (no React).
import type { Status } from "@/components/ds/status";

/** Board status → shared status vocabulary (never colour-only: the icon carries an sr-only label). */
export function recentStatus(status: string): { status: Status; label: string } {
  switch (status) {
    case "released": return { status: "ok", label: "Released" };
    case "verified_pass": return { status: "ok", label: "Passed" };
    case "claimed": return { status: "running", label: "Building" };
    case "submitted": return { status: "running", label: "Verifying" };
    case "verified_fail": return { status: "warn", label: "Retrying" };
    case "blocked_human": return { status: "human", label: "Needs you" };
    case "blocked": return { status: "bad", label: "Blocked" };
    case "cancelled": return { status: "pending", label: "Cancelled" };
    default: return { status: "pending", label: "Queued" };
  }
}

/** Initial planner rows (`ask-` plan's planning task) in the planning stage get planner progress labels. */
export function itemStatus(stage: string, it: { kind: string; status: string; plan_id?: string }): { status: Status; label: string } {
  if (stage === "planning" && it.kind === "task" && it.plan_id?.startsWith("ask-")) {
    switch (it.status) {
      case "queued": return { status: "pending", label: "Waiting for planner" };
      case "claimed": return { status: "running", label: "Planning" };
      case "submitted": return { status: "running", label: "Drafting plan" };
      case "verified_fail": return { status: "warn", label: "Planning failed, retrying" };
    }
  }
  return recentStatus(it.status);
}

/** "4 min ago" relative to the payload's generated_at (deterministic in tests). */
export function ago(at: string | null, now: string): string {
  if (!at) return "";
  const s = Math.max(0, (Date.parse(now) - Date.parse(at)) / 1000);
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Milliseconds from `from` to `to` (RFC 3339); null when either is missing, unparsable or the span is negative. */
export function spanMs(from?: string | null, to?: string | null): number | null {
  if (!from || !to) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** "42s", "8m 41s", "2h 05m", "10d 12h": a span for stage durations and waits; "" for null. */
export function fmtDuration(ms: number | null): string {
  if (ms === null) return "";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(s / 86_400)}d ${String(Math.floor((s % 86_400) / 3600)).padStart(2, "0")}h`;
}
