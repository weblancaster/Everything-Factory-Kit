import type { MouseEvent, ReactNode } from "react";
import type { VariantProps } from "class-variance-authority";
import { Button as UiButton, type buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const ICON_SIZE = { sm: "size-8 p-0 [&_svg]:size-4", md: "size-10 p-0 [&_svg]:size-5" } as const;

export type IconButtonProps = Pick<VariantProps<typeof buttonVariants>, "size"> & { variant?: "secondary" | "ghost" } & {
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
    <UiButton variant={variant} size={size} aria-label={hint ? `${label} (${hint})` : label} title={label} disabled={disabled} onClick={disabled ? undefined : onClick}
      className={cn(ICON_SIZE[size ?? "md"], className)}>
      <span aria-hidden="true" className="inline-flex">{icon}</span>
      {hint && (
        <>
          <span aria-hidden="true" data-indicator className="absolute top-1.5 right-1.5 size-2 rounded-pill bg-bad ring-2 ring-card" />
          <span className="sr-only">{hint}</span>
        </>
      )}
    </UiButton>
  );
}
