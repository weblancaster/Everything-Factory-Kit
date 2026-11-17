import type { ReactNode } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

export const panelVariants = cva("flex min-w-0 flex-col gap-4 rounded-xl p-6 text-ink", {
  variants: { surface: { panel: "bg-panel", card: "bg-card shadow-1", glass: "glass border border-line" } },
  defaultVariants: { surface: "card" },
});

export type PanelProps = VariantProps<typeof panelVariants> & {
  title?: string;
  subtitle?: string;
  badge?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
};

/** Rounded surface with a one-line title/subtitle (ellipsis + title attr), optional badge and actions. */
export function Panel({ surface, title, subtitle, badge, actions, children, className }: PanelProps) {
  return (
    <section aria-label={title} className={cn(panelVariants({ surface }), className)}>
      {(title || actions) && (
        <header className="flex min-w-0 items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-2">
              {title && <h2 title={title} className="m-0 min-w-0 truncate text-heading leading-tight font-semibold tracking-tight">{title}</h2>}
              {badge}
            </div>
            {subtitle && <p title={subtitle} className="m-0 min-w-0 truncate text-label text-ink-2">{subtitle}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}
