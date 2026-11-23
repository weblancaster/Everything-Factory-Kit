import * as React from "react";
import { cn } from "@/lib/utils";

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn("h-10 w-full min-w-0 rounded-md border border-line-strong bg-card px-3 text-body text-ink outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus disabled:bg-panel disabled:text-ink-2 aria-invalid:border-bad-ink h-auto py-2", className)}
      {...props}
    />
  );
}

export { Textarea };
