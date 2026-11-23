import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "@/lib/utils";

export const buttonVariants = cva(
  "relative inline-flex shrink-0 items-center justify-center gap-2 rounded-pill font-medium whitespace-nowrap transition-colors duration-150 ease-out select-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed [&_svg]:shrink-0",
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

export type ButtonProps = React.ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean };

/** The one button implementation; ds/Button and ds/IconButton wrap it. */
function Button({ className, variant, size, asChild = false, type = "button", ref, ...props }: ButtonProps) {
  const Comp = asChild ? Slot.Root : "button";
  return (
    <Comp
      type={asChild ? undefined : type}
      ref={ref}
      data-slot="button"
      data-variant={variant ?? "secondary"}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export { Button };
