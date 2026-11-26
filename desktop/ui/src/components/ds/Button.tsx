import type { MouseEvent, ReactNode } from "react";
import type { VariantProps } from "class-variance-authority";
import { Button as UiButton, type buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Spinner } from "./Spinner";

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
  /** DOM id (e.g. a Board row's Details button, focused again on return). */
  id?: string;
};

/** Pill button. Loading keeps the label for width, sets aria-busy/aria-disabled, and ignores clicks. */
export function Button({ variant, size, children, onClick, disabled, loading, trailingIcon, type = "button", className, primaryAction, pressed, id }: ButtonProps) {
  const inert = Boolean(loading || disabled);
  return (
    <UiButton
      id={id}
      type={type}
      disabled={disabled}
      variant={variant}
      size={size}
      data-primary-action={primaryAction ? "" : undefined}
      aria-pressed={pressed}
      aria-busy={loading ? true : undefined}
      aria-disabled={loading ? true : undefined}
      onClick={inert ? undefined : onClick}
      className={className}
    >
      <span className={cn("inline-flex items-center gap-2", loading && "invisible")}>{children}{trailingIcon}</span>
      {loading && <Spinner size="sm" label="Loading" className="absolute inset-0 justify-center" />}
    </UiButton>
  );
}
