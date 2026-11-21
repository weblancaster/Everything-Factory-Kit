import type { MouseEvent, ReactNode } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { Spinner } from "./Spinner";

export const buttonVariants = cva(
  "relative inline-flex shrink-0 items-center justify-center gap-2 rounded-pill font-medium whitespace-nowrap transition-colors duration-150 ease-out outline-none select-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary: "bg-ink text-card hover:bg-ink-2",
        secondary: "border border-line-strong bg-card text-ink hover:bg-panel",
        ghost: "bg-transparent text-ink hover:bg-panel",
        destructive: "bg-bad-ink text-card hover:bg-ink",
        "destructive-outline": "border border-bad-ink bg-transparent text-bad-ink hover:bg-panel",
      },
      size: { sm: "h-8 px-3 text-label [&_svg]:size-3.5", md: "h-10 px-4 text-body [&_svg]:size-4" },
    },
    defaultVariants: { variant: "secondary", size: "md" },
  },
);

export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive" | "destructive-outline";
export type ButtonSize = "sm" | "md";
export type ButtonProps = VariantProps<typeof buttonVariants> & {
  children: ReactNode;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  loading?: boolean;
  trailingIcon?: ReactNode;
  type?: "button" | "submit";
  className?: string;
  /** Marks the pane's primary action (Enter in the Inbox focuses it). */
  primaryAction?: boolean;
  /** Toggle state; renders aria-pressed. Omit for plain buttons. */
  pressed?: boolean;
};

/** Pill button. Loading keeps the label for width, sets aria-busy/aria-disabled, and ignores clicks. */
export function Button({ variant, size, children, onClick, disabled, loading, trailingIcon, type = "button", className, primaryAction, pressed }: ButtonProps) {
  const inert = Boolean(loading || disabled);
  return (
    <button
      type={type}
      disabled={disabled}
      data-variant={variant ?? "secondary"}
      data-primary-action={primaryAction ? "" : undefined}
      aria-pressed={pressed}
      aria-busy={loading ? true : undefined}
      aria-disabled={loading ? true : undefined}
      onClick={inert ? undefined : onClick}
      className={cn(buttonVariants({ variant, size }), className)}
    >
      <span className={cn("inline-flex items-center gap-2", loading && "invisible")}>{children}{trailingIcon}</span>
      {loading && <Spinner size="sm" label="Loading" className="absolute inset-0 justify-center" />}
    </button>
  );
}
