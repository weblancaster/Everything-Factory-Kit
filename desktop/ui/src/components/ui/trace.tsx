// shadcn/ui Trace (registry radix-nova `trace`, https://ui.shadcn.com/docs/components/radix/trace),
// adapted for EFK: lucide ChevronRight for IconPlaceholder, a "human" status, token text colours,
// pending lines stay readable (no opacity-60), no height animation. Keep the export names and data-slots.
import * as React from "react";
import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

export type TraceStatus = "running" | "error" | "pending" | "human";

function Trace({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="trace" className={cn("group/trace flex min-w-0 flex-col gap-2 text-label", className)} {...props} />;
}

function TraceLine({ status, className, ...props }: React.ComponentProps<"div"> & { status?: TraceStatus }) {
  return (
    <div
      data-slot="trace-line"
      data-status={status}
      className={cn(
        "flex w-fit max-w-full min-w-0 items-center gap-2 text-label text-ink",
        "data-[status=pending]:text-ink-2 data-[status=error]:text-bad-ink data-[status=human]:text-human-ink data-[status=running]:text-running-ink",
        "data-[status=running]:*:data-[slot=trace-title]:shimmer",
        className,
      )}
      {...props}
    />
  );
}

function TraceIcon({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="trace-icon" aria-hidden="true" className={cn("flex size-4 shrink-0 items-center justify-center [&_svg:not([class*='size-'])]:size-4", className)} {...props} />;
}

function TraceTitle({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="trace-title" className={cn("min-w-0 truncate motion-reduce:shimmer-none", className)} {...props} />;
}

function TraceDescription({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="trace-description" className={cn("shrink-0 text-ink-2 tabular-nums", className)} {...props} />;
}

function TraceCollapsible({ ...props }: React.ComponentProps<typeof Collapsible>) {
  return <Collapsible data-slot="trace-collapsible" {...props} />;
}

function TraceCollapsibleTrigger({ className, children, ...props }: React.ComponentProps<typeof CollapsibleTrigger>) {
  return (
    <CollapsibleTrigger
      data-slot="trace-collapsible-trigger"
      className={cn(
        "group/trace-collapsible-trigger flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent p-0 text-left",
        "focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        className,
      )}
      {...props}
    >
      {children}
      <TraceIcon className="text-ink-2 transition-transform motion-reduce:transition-none group-aria-expanded/trace-collapsible-trigger:rotate-90">
        <ChevronRight className="stroke-icon" />
      </TraceIcon>
    </CollapsibleTrigger>
  );
}

function TraceCollapsibleContent({ className, children, ...props }: React.ComponentProps<typeof CollapsibleContent>) {
  return (
    <CollapsibleContent data-slot="trace-collapsible-content" className="min-w-0" {...props}>
      <div className={cn("mt-2 mb-1 ml-[calc(--spacing(2)-1px)] min-w-0 border-l border-line pr-1 pl-4 leading-body wrap-break-word text-ink", className)}>{children}</div>
    </CollapsibleContent>
  );
}

export { Trace, TraceLine, TraceIcon, TraceTitle, TraceDescription, TraceCollapsible, TraceCollapsibleTrigger, TraceCollapsibleContent };
