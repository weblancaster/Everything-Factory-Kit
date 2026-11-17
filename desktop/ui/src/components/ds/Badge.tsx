import type { ReactNode } from "react";
import { cva } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { STATUS_FILL, STATUS_INK, STATUS_LABEL, type Status } from "./status";

export type BadgeTone = "neutral" | "accent" | "accent-2" | Status;

const TONE: Record<BadgeTone, string> = {
  neutral: "bg-panel text-ink border border-line",
  accent: "bg-accent-fill text-accent-ink",
  "accent-2": "bg-accent-2-fill text-accent-2-ink",
  ok: `${STATUS_FILL.ok} ${STATUS_INK.ok}`, warn: `${STATUS_FILL.warn} ${STATUS_INK.warn}`, bad: `${STATUS_FILL.bad} ${STATUS_INK.bad}`,
  running: `${STATUS_FILL.running} ${STATUS_INK.running}`, human: `${STATUS_FILL.human} ${STATUS_INK.human}`, pending: `${STATUS_FILL.pending} ${STATUS_INK.pending}`,
};

export const badgeVariants = cva("inline-flex max-w-[24ch] min-w-0 items-center gap-1.5 rounded-pill px-2.5 py-0.5 text-caption font-medium leading-body", {
  variants: { tone: TONE },
  defaultVariants: { tone: "neutral" },
});

export type BadgeProps = { children: ReactNode; tone?: BadgeTone; dot?: boolean; className?: string };

/** Chip; status tones always carry text (the children) and the dot is decorative. Max 24ch, ellipsis + title. */
export function Badge({ children, tone = "neutral", dot, className }: BadgeProps) {
  const title = typeof children === "string" ? children : undefined;
  const status = tone in STATUS_LABEL ? (tone as Status) : undefined;
  return (
    <span data-tone={tone} title={title} className={cn(badgeVariants({ tone }), className)}>
      {dot && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-pill bg-current" />}
      <span className="truncate">{children}</span>
      {status && typeof children !== "string" && <span className="sr-only">{STATUS_LABEL[status]}</span>}
    </span>
  );
}
