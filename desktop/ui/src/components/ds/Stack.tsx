import type { ReactNode } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

export const stackVariants = cva("flex min-w-0", {
  variants: {
    direction: { column: "flex-col", row: "flex-row" },
    gap: { 0: "gap-0", 1: "gap-1", 2: "gap-2", 3: "gap-3", 4: "gap-4", 5: "gap-6", 6: "gap-8", 7: "gap-12" },
    align: { start: "items-start", center: "items-center", end: "items-end", stretch: "items-stretch", baseline: "items-baseline" },
    justify: { start: "justify-start", center: "justify-center", end: "justify-end", between: "justify-between" },
    wrap: { true: "flex-wrap", false: "" },
  },
  defaultVariants: { direction: "column", gap: 3, align: "stretch", justify: "start", wrap: false },
});

export type StackProps = VariantProps<typeof stackVariants> & { children?: ReactNode; className?: string; as?: "div" | "ul" | "section" };

/** Flex layout on the EFK spacing scale (gap 1-7 = --space-1..7). */
export function Stack({ direction, gap, align, justify, wrap, className, children, as: Tag = "div" }: StackProps) {
  return <Tag className={cn(stackVariants({ direction, gap, align, justify, wrap }), className)}>{children}</Tag>;
}
