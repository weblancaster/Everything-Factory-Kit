import type { ReactNode } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

export const textVariants = cva("m-0", {
  variants: {
    role: {
      caption: "text-caption leading-body",
      label: "text-label leading-body font-medium",
      body: "text-body leading-body",
      heading: "text-heading leading-tight font-semibold tracking-tight",
      title: "text-title leading-tight font-semibold tracking-tight",
      display: "text-display leading-tight font-semibold tracking-tight",
    },
    tone: { ink: "text-ink", muted: "text-ink-2" },
    mono: { true: "font-mono", false: "" },
    truncate: { true: "block min-w-0 truncate", false: "" },
  },
  defaultVariants: { role: "body", tone: "ink", mono: false, truncate: false },
});

const TAG = { caption: "span", label: "span", body: "p", heading: "h2", title: "h2", display: "h1" } as const;

export type TextProps = VariantProps<typeof textVariants> & {
  children: ReactNode;
  as?: "span" | "p" | "h1" | "h2" | "h3" | "div";
  className?: string;
};

/** Typography primitive. `truncate` = single line + ellipsis + `title` with the full string. */
export function Text({ role, tone, mono, truncate, as, className, children }: TextProps) {
  const Tag = as ?? TAG[role ?? "body"];
  const title = truncate && typeof children === "string" ? children : undefined;
  return <Tag title={title} className={cn(textVariants({ role, tone, mono, truncate }), className)}>{children}</Tag>;
}
