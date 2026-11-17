import { cn } from "@/lib/utils";
import { StatusIcon } from "./StatusIcon";
import { STATUS_FILL, STATUS_INK, STATUS_LABEL, type Status } from "./status";

export type StatusPillProps = { status: Status; label?: string; className?: string };

/** Icon + visible text on the status fill (e.g. "Running" with spinner). */
export function StatusPill({ status, label = STATUS_LABEL[status], className }: StatusPillProps) {
  return (
    <span data-status={status} className={cn("inline-flex h-8 items-center gap-2 rounded-pill pr-3.5 pl-2.5 text-label font-medium", STATUS_FILL[status], STATUS_INK[status], className)}>
      <span aria-hidden="true" className="inline-flex"><StatusIcon status={status} label="" /></span>
      <span>{label}</span>
    </span>
  );
}
