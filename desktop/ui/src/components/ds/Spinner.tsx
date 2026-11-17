import { LoaderCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export type SpinnerProps = { size?: "sm" | "md"; label?: string; className?: string };

/** Rotating loader; reduced motion swaps rotation for an opacity pulse. */
export function Spinner({ size = "md", label = "Loading", className }: SpinnerProps) {
  return (
    <span role="status" className={cn("inline-flex items-center", className)}>
      <LoaderCircle aria-hidden="true" className={cn("stroke-icon animate-spin motion-reduce:animate-pulse", size === "sm" ? "size-3.5" : "size-5")} />
      <span className="sr-only">{label}</span>
    </span>
  );
}
