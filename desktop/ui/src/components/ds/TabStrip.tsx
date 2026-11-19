import { cn } from "@/lib/utils";

export type AppTab = "overview" | "board" | "routines";
export const APP_TABS: { id: AppTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "board", label: "Board" },
  { id: "routines", label: "Routines" },
];

/** Pill segmented control for the three app tabs; the current one is a white pill and `aria-selected`. */
export function TabStrip({ current, hrefs }: { current: AppTab; hrefs: Record<AppTab, string> }) {
  return (
    <nav aria-label="Sections">
      <ul role="tablist" aria-label="Sections" className="m-0 inline-flex list-none gap-1 rounded-pill bg-panel p-1">
        {APP_TABS.map((t) => {
          const on = t.id === current;
          return (
            <li key={t.id} role="presentation">
              <a
                role="tab"
                href={hrefs[t.id]}
                aria-selected={on}
                aria-current={on ? "page" : undefined}
                className={cn("inline-flex h-8 items-center rounded-pill px-4 text-label font-medium outline-none focus-visible:outline-2 focus-visible:outline-focus", on ? "bg-card text-ink shadow-1" : "text-ink-2 hover:text-ink")}
              >
                {t.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
