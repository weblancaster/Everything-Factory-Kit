import { Circle, CircleCheck, CircleX, TriangleAlert, UserRound } from "lucide-react";
import { cn } from "@/lib/utils";
import { Spinner } from "./Spinner";
import { STATUS_INK, STATUS_LABEL, type Status } from "./status";

const ICON = { ok: CircleCheck, warn: TriangleAlert, bad: CircleX, human: UserRound, pending: Circle } as const;

export type StatusIconProps = { status: Status; label?: string; className?: string };

/** Status glyph with a visually hidden text label (never colour-only). */
export function StatusIcon({ status, label = STATUS_LABEL[status], className }: StatusIconProps) {
  if (status === "running")
    return (
      <span data-status={status} className={cn("inline-flex items-center", STATUS_INK.running, className)}>
        <Spinner size="sm" decorative />
        <span className="sr-only">{label}</span>
      </span>
    );
  const Icon = ICON[status];
  return (
    <span data-status={status} className={cn("inline-flex items-center", STATUS_INK[status], className)}>
      <Icon aria-hidden="true" className="stroke-icon size-4" />
      <span className="sr-only">{label}</span>
    </span>
  );
}
