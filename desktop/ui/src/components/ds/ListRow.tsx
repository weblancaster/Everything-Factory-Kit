import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type ListRowProps = { title: string; subtitle?: string; media?: ReactNode; trailing?: ReactNode; className?: string; onClick?: () => void; id?: string; current?: boolean; ariaLabel?: string };

/**
 * Row: media slot, one-line title and subtitle (ellipsis + title attr), trailing slot.
 * With `onClick`, media + text become one button; trailing controls stay siblings (no nested buttons).
 */
export function ListRow({ title, subtitle, media, trailing, className, onClick, id, current, ariaLabel }: ListRowProps) {
  const body = (
    <>
      {media && <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-md bg-panel text-ink">{media}</span>}
      <span className="flex min-w-0 flex-1 flex-col">
        <span title={title} className="truncate text-body font-medium text-ink">{title}</span>
        {subtitle && <span title={subtitle} className="truncate text-label text-ink-2">{subtitle}</span>}
      </span>
    </>
  );
  return (
    <li aria-current={current ? "true" : undefined} className={cn("flex min-w-0 list-none items-center gap-3 border-b border-line py-3 last:border-b-0", current && "rounded-md bg-panel ring-1 ring-line-strong", className)}>
      {onClick ? (
        <button type="button" id={id} aria-label={ariaLabel} data-row-button onClick={onClick} className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-md border-0 bg-transparent p-0 text-left text-ink hover:bg-panel focus-visible:outline-2 focus-visible:outline-focus focus-visible:ring-2 focus-visible:ring-accent">
          {body}
        </button>
      ) : body}
      {trailing && <span className="flex shrink-0 items-center gap-2">{trailing}</span>}
    </li>
  );
}
