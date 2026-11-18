import { LoaderCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export type SpinnerProps = { size?: "sm" | "md"; label?: string; /** Purely visual (the surrounding name already says it): no status region. */ decorative?: boolean; className?: string };

/** Rotating loader; reduced motion swaps rotation for an opacity pulse. */
export function Spinner({ size = "md", label = "Loading", decorative, className }: SpinnerProps) {
  const icon = <LoaderCircle aria-hidden="true" className={cn("stroke-icon animate-spin motion-reduce:animate-pulse", size === "sm" ? "size-3.5" : "size-5")} />;
  if (decorative) return <span aria-hidden="true" className={cn("inline-flex items-center", className)}>{icon}</span>;
  return (
    <span role="status" className={cn("inline-flex items-center", className)}>
      <LoaderCircle aria-hidden="true" className={cn("stroke-icon animate-spin motion-reduce:animate-pulse", size === "sm" ? "size-3.5" : "size-5")} />
      <span className="sr-only">{label}</span>
    </span>
  );
}
