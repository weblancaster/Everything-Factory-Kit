import type { MouseEvent, ReactNode } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

export const iconButtonVariants = cva(
  "relative inline-flex shrink-0 items-center justify-center rounded-pill transition-colors duration-150 ease-out focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:shrink-0",
  {
    variants: {
      variant: { secondary: "border border-line-strong bg-card text-ink hover:bg-panel", ghost: "bg-transparent text-ink hover:bg-panel" },
      size: { sm: "size-8 [&_svg]:size-4", md: "size-10 [&_svg]:size-5" },
    },
    defaultVariants: { variant: "secondary", size: "md" },
  },
);

export type IconButtonProps = VariantProps<typeof iconButtonVariants> & {
  /** Accessible name; required because the button has no visible text. */
  label: string;
  icon: ReactNode;
  /** Shows a --bad dot plus hidden text, e.g. "new". */
  indicator?: string | boolean;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  className?: string;
};

export function IconButton({ label, icon, indicator, onClick, disabled, variant, size, className }: IconButtonProps) {
  const hint = indicator === true ? "new" : indicator || undefined;
  return (
    <button type="button" aria-label={hint ? `${label} (${hint})` : label} title={label} disabled={disabled} onClick={disabled ? undefined : onClick}
      className={cn(iconButtonVariants({ variant, size }), className)}>
      <span aria-hidden="true" className="inline-flex">{icon}</span>
      {hint && (
        <>
          <span aria-hidden="true" data-indicator className="absolute top-1.5 right-1.5 size-2 rounded-pill bg-bad ring-2 ring-card" />
          <span className="sr-only">{hint}</span>
        </>
      )}
    </button>
  );
}
