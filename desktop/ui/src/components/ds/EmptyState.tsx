import type { ReactNode } from "react";
import { Inbox, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";

export type EmptyStateProps = { title: string; description?: string; tone?: "empty" | "error"; action?: ReactNode; className?: string };

export function EmptyState({ title, description, tone = "empty", action, className }: EmptyStateProps) {
  const Icon = tone === "error" ? TriangleAlert : Inbox;
  return (
    <div role={tone === "error" ? "alert" : "status"} className={cn("flex flex-col items-center gap-2 rounded-lg px-6 py-8 text-center", className)}>
      <Icon aria-hidden="true" className={cn("stroke-icon size-6", tone === "error" ? "text-bad-ink" : "text-ink-2")} />
      <p className="m-0 text-body font-medium text-ink">{title}</p>
      {description && <p className="m-0 max-w-sm text-label text-ink-2">{description}</p>}
      {action}
    </div>
  );
}
