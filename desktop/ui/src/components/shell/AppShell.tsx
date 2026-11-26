import { createContext, useContext, type ReactNode } from "react";
import { Activity, Bell, BellOff, Bot, Moon, Sun, SunMoon, CalendarClock, HeartPulse, Inbox, Info, LayoutGrid, Plus, Power, Server, Settings, Workflow } from "lucide-react";
import { IconButton } from "@/components/ds/IconButton";
import { useThemePreference, THEME_LABEL, type ThemePreference } from "@/theme";
import { useNotifyEnabled } from "@/notifySetting";
import { Badge } from "@/components/ds/Badge";
import { BrandMark } from "@/components/ds/BrandMark";
import { cn } from "@/lib/utils";

export type ShellFactory = { id: string; name: string; needsYou: number | null; href: string; disabled?: boolean };
export type ShellView = { id: "inbox" | "pipeline" | "routines" | "activity" | "health" | "settings"; label: string; href: string; count?: number };
export type ShellControls = {
  daemon: "running" | "stopped" | "not_installed" | "unknown";
  killswitch: boolean | null;
  /** Sidebar autonomy badge text (`1 plan auto` / `Off`); null/absent hides the row (older efk). */
  autonomy?: string | null;
};

const VIEW_ICON = { inbox: Inbox, pipeline: Workflow, routines: CalendarClock, activity: Activity, health: HeartPulse, settings: Settings } as const;
const DAEMON = {
  running: <Badge tone="ok" dot>Running</Badge>,
  stopped: <Badge tone="warn" dot>Stopped</Badge>,
  not_installed: <Badge tone="warn" dot>Not installed</Badge>,
  unknown: <Badge>Unknown</Badge>,
} as const;

const item = (on: boolean) =>
  cn(
    "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-label focus-visible:outline-2 focus-visible:outline-focus",
    on ? "bg-card font-medium text-ink shadow-1" : "text-ink-2 hover:text-ink",
  );

/** Sidebar (factories, views, daemon/killswitch) + scrolling main column + optional right pane. */
const THEME_ICON: Record<ThemePreference, ReactNode> = { system: <SunMoon aria-hidden="true" />, light: <Sun aria-hidden="true" />, dark: <Moon aria-hidden="true" /> };

export function ThemeToggle({ preference, onCycle }: { preference: ThemePreference; onCycle: () => void }) {
  return (
    <div className="flex items-center gap-2 text-label">
      <SunMoon aria-hidden="true" className="stroke-icon size-4 shrink-0" />Theme
      <span className="ml-auto"><IconButton size="sm" variant="ghost" label={`Theme: ${THEME_LABEL[preference]}. Click to change.`} icon={THEME_ICON[preference]} onClick={onCycle} /></span>
    </div>
  );
}

export function NotificationsToggle({ enabled, onToggle }: { enabled: boolean; onToggle: () => void }) {
  return (
    <div className="flex items-center gap-2 text-label">
      <Bell aria-hidden="true" className="stroke-icon size-4 shrink-0" />Notifications
      <span className="ml-auto"><IconButton size="sm" variant="ghost" label={`Notifications: ${enabled ? "On" : "Off"}. Click to change.`} icon={enabled ? <Bell aria-hidden="true" /> : <BellOff aria-hidden="true" />} onClick={onToggle} /></span>
    </div>
  );
}

export type ShellActions = { onNewFactory?: () => void; onAbout?: () => void };
/** App-level sidebar actions (New factory, About), provided once by OverviewScreen for every AppShell. */
export const ShellActionsContext = createContext<ShellActions>({});

const ALL_FACTORIES_HREF = "#factories";

/**
 * Sidebar + main column. `current` null = no factory selected (All factories): no Views nav and no per-factory
 * status rows; the app-level rows (Notifications, Theme, About) always render.
 */
export function AppShell({ factories, current = null, views, view, controls, onNewFactory, onAbout, children }: {
  factories: ShellFactory[];
  current?: string | null;
  views?: ShellView[];
  view?: ShellView["id"];
  controls?: ShellControls | null;
  children: ReactNode;
} & ShellActions) {
  const ctx = useContext(ShellActionsContext);
  const newFactory = onNewFactory ?? ctx.onNewFactory;
  const about = onAbout ?? ctx.onAbout;
  const [preference, cycle] = useThemePreference();
  const [notify, setNotify] = useNotifyEnabled();
  return (
    <div className="relative flex h-screen overflow-hidden bg-canvas text-ink">
      <aside aria-label="Sidebar" className="flex w-56 shrink-0 flex-col gap-6 overflow-y-auto border-r border-line bg-panel p-4">
        <div data-tauri-drag-region aria-hidden="true" className="hidden mac:block h-10 shrink-0 -mx-4 -mt-4" />
        <BrandMark />
        <nav aria-label="Factories" className="flex flex-col gap-1">
          <a href={ALL_FACTORIES_HREF} aria-current={current === null ? "page" : undefined} className={item(current === null)}>
            <LayoutGrid aria-hidden="true" className="stroke-icon size-4" />
            <span className="flex-1">All factories</span>
          </a>
          {newFactory && (
            <button type="button" onClick={newFactory} className={cn(item(false), "w-full text-left")}>
              <Plus aria-hidden="true" className="stroke-icon size-4" />
              <span className="flex-1">New factory</span>
            </button>
          )}
          <p className="m-0 mt-3 px-2 text-caption text-ink-2">Factories</p>
          {factories.length === 0 && <p className="m-0 px-2 text-label text-ink-2">No factories yet</p>}
          {factories.map((f) => (
            <a key={f.id} href={f.disabled ? undefined : f.href} aria-current={f.id === current ? "page" : undefined} aria-disabled={f.disabled || undefined} className={item(f.id === current)}>
              <span title={f.name} className="min-w-0 flex-1 truncate">{f.name}</span>
              {f.needsYou ? <Badge tone="human">{f.needsYou}</Badge> : null}
            </a>
          ))}
        </nav>
        {views?.length ? <nav aria-label="Views" className="flex flex-col gap-1">
          <p className="m-0 px-2 text-caption text-ink-2">Views</p>
          {views.map((v) => {
            const I = VIEW_ICON[v.id];
            return (
              <a key={v.id} href={v.href} aria-current={v.id === view ? "page" : undefined} className={item(v.id === view)}>
                <I aria-hidden="true" className="stroke-icon size-4" />
                <span className="flex-1">{v.label}</span>
                {v.count ? <Badge tone="human">{v.count}</Badge> : null}
              </a>
            );
          })}
        </nav> : null}
        <section aria-label="Factory status" className="mt-auto flex flex-col gap-2 rounded-lg bg-card p-3 shadow-1">
          {controls && <FactoryControls controls={controls} />}
          <NotificationsToggle enabled={notify} onToggle={() => setNotify(!notify)} />
          <ThemeToggle preference={preference} onCycle={cycle} />
          {about && (
            <button type="button" onClick={about} className="flex items-center gap-2 rounded-md text-left text-label text-ink hover:text-ink-2 focus-visible:outline-2 focus-visible:outline-focus">
              <Info aria-hidden="true" className="stroke-icon size-4 shrink-0" />About this app
            </button>
          )}
        </section>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col gap-6 relative overflow-y-auto p-6 *:shrink-0">
        <div data-tauri-drag-region aria-hidden="true" className="hidden mac:block h-10 shrink-0 sticky -top-6 z-10 -mx-6 -mt-6 bg-canvas" />
        {children}
      </main>
    </div>
  );
}

/** Per-factory status rows; absent when no factory is selected. */
function FactoryControls({ controls }: { controls: ShellControls }) {
  return (
    <>
      <div className="flex items-center gap-2 text-label">
        <Server aria-hidden="true" className="stroke-icon size-4 shrink-0" />Daemon<span className="ml-auto">{DAEMON[controls.daemon]}</span>
      </div>
      <div className="flex items-center gap-2 text-label">
        <Power aria-hidden="true" className="stroke-icon size-4 shrink-0" />Killswitch
        <span className="ml-auto">{controls.killswitch === null ? <Badge>Unknown</Badge> : controls.killswitch ? <Badge tone="bad" dot>On</Badge> : <Badge tone="ok" dot>Off</Badge>}</span>
      </div>
      {controls.autonomy != null && (
        <div className="flex items-center gap-2 text-label">
          <Bot aria-hidden="true" className="stroke-icon size-4 shrink-0" />Autonomy
          <span className="ml-auto">{controls.autonomy === "Off" ? <Badge>Off</Badge> : <Badge tone="accent">{controls.autonomy}</Badge>}</span>
        </div>
      )}
    </>
  );
}
