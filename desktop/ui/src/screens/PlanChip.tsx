import { ListChecks } from "lucide-react";

/** Chip click: open the plan, and never let the row underneath open its own panel too. */
export const chipClick = (onOpen: (planId: string) => void, planId: string) => (e: { stopPropagation: () => void }) => {
  e.stopPropagation();
  onOpen(planId);
};

/** The "part of plan X" chip on a row (only rendered when the row has a plan_id). */
export function PlanChip({ planId, label, onOpen }: { planId: string; label: string; onOpen: (planId: string) => void }) {
  return (
    <button
      type="button"
      data-plan-chip
      title={`Open plan ${planId}`}
      onClick={chipClick(onOpen, planId)}
      className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-pill border border-line bg-panel px-2 py-0.5 text-caption font-medium text-ink-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-focus"
    >
      <ListChecks aria-hidden="true" className="stroke-icon size-3 shrink-0" />
      <span className="truncate">{label}</span>
    </button>
  );
}
