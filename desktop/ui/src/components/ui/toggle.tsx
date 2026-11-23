import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Toggle as TogglePrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

export const toggleVariants = cva(
  "inline-flex h-8 items-center justify-center gap-2 rounded-pill border border-line-strong bg-card px-3 text-label whitespace-nowrap text-ink outline-none transition-colors duration-150 ease-out hover:bg-panel focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50 data-[state=on]:border-ink data-[state=on]:bg-ink data-[state=on]:text-card",
  { variants: {}, defaultVariants: {} },
);

function Toggle({ className, ...props }: React.ComponentProps<typeof TogglePrimitive.Root> & VariantProps<typeof toggleVariants>) {
  return <TogglePrimitive.Root data-slot="toggle" className={cn(toggleVariants(), className)} {...props} />;
}

export { Toggle };
