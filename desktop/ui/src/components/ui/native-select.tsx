import * as React from "react";
import { cn } from "@/lib/utils";

/** Styled native <select>: the OS menu renders above top-layer dialogs. */
function NativeSelect({ className, ...props }: React.ComponentProps<"select">) {
  return (
    <select
      data-slot="native-select"
      className={cn("h-10 w-full min-w-0 rounded-md border border-line-strong bg-card px-3 text-body text-ink outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus disabled:bg-panel disabled:text-ink-2 aria-invalid:border-bad-ink", className)}
      {...props}
    />
  );
}

export { NativeSelect };
