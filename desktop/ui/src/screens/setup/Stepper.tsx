import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { STAGES, type Stage } from "@/setup";

/** The modal's left rail: the five stages, display-only (no navigation). */
export function Stepper({ current }: { current: Stage }) {
  const at = STAGES.indexOf(current);
  return (
    <ol className="m-0 flex flex-col gap-1 p-0">
      {STAGES.map((s, i) => {
        const state = i < at ? "done" : i === at ? "current" : "upcoming";
        return (
          <li key={s} data-stage={s} data-state={state} aria-current={state === "current" ? "step" : undefined}
            className={cn("flex list-none items-center gap-3 rounded-sm px-3 py-2 text-label", state === "current" ? "bg-card font-semibold text-ink shadow-1" : "text-ink-2")}>
            <span aria-hidden="true" className={cn("flex size-6 shrink-0 items-center justify-center rounded-pill border text-caption font-semibold",
              state === "done" ? "border-ink bg-ink text-card" : state === "current" ? "border-accent-ink text-accent-ink" : "border-line-strong")}>
              {state === "done" ? <Check className="stroke-icon size-3.5" /> : i + 1}
            </span>
            <span className="max-xl:sr-only">{s}</span>
            {state === "done" && <span className="sr-only">(done)</span>}
          </li>
        );
      })}
    </ol>
  );
}
