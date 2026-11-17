// Shared status vocabulary: every status has a text label (never colour-only).
export type Status = "ok" | "warn" | "bad" | "running" | "human" | "pending";
export const STATUSES: Status[] = ["ok", "warn", "bad", "running", "human", "pending"];
export const STATUS_LABEL: Record<Status, string> = {
  ok: "Passed", warn: "Warning", bad: "Failed", running: "Running", human: "Awaiting review", pending: "Pending",
};
export const STATUS_INK: Record<Status, string> = {
  ok: "text-ok-ink", warn: "text-warn-ink", bad: "text-bad-ink", running: "text-running-ink", human: "text-human-ink", pending: "text-ink-2",
};
export const STATUS_FILL: Record<Status, string> = {
  ok: "bg-ok-fill", warn: "bg-warn-fill", bad: "bg-bad-fill", running: "bg-running-fill", human: "bg-human-fill", pending: "bg-panel",
};
