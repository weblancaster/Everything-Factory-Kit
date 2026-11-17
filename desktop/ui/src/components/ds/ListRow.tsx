import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type ListRowProps = { title: string; subtitle?: string; media?: ReactNode; trailing?: ReactNode; className?: string };

/** Row: media slot, one-line title and subtitle (ellipsis + title attr), trailing slot. */
export function ListRow({ title, subtitle, media, trailing, className }: ListRowProps) {
  return (
    <li className={cn("flex min-w-0 list-none items-center gap-3 border-b border-line py-3 last:border-b-0", className)}>
      {media && <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-md bg-panel text-ink">{media}</span>}
      <span className="flex min-w-0 flex-1 flex-col">
        <span title={title} className="truncate text-body font-medium text-ink">{title}</span>
        {subtitle && <span title={subtitle} className="truncate text-label text-ink-2">{subtitle}</span>}
      </span>
      {trailing && <span className="flex shrink-0 items-center gap-2">{trailing}</span>}
    </li>
  );
}
