import type { ReactNode } from "react";
import { Activity, Bell, BellOff, Bot, Moon, Sun, SunMoon, CalendarClock, HeartPulse, Inbox, Power, Server, Settings, Workflow } from "lucide-react";
import { IconButton } from "@/components/ds/IconButton";
import { useThemePreference, THEME_LABEL, type ThemePreference } from "@/theme";
import { useNotifyEnabled } from "@/notifySetting";
import { Badge } from "@/components/ds/Badge";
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

export function AppShell({ factories, current, views, view, controls, children }: {
  factories: ShellFactory[];
  current: string;
  views: ShellView[];
  view: ShellView["id"];
  controls: ShellControls;
  children: ReactNode;
}) {
  const [preference, cycle] = useThemePreference();
  const [notify, setNotify] = useNotifyEnabled();
  return (
    <div className="relative flex h-screen overflow-hidden bg-canvas text-ink">
      <aside aria-label="Sidebar" className="flex w-56 shrink-0 flex-col gap-6 overflow-y-auto border-r border-line bg-panel p-4">
        <div data-tauri-drag-region aria-hidden="true" className="hidden mac:block h-10 shrink-0 -mx-4 -mt-4" />
        <p className="m-0 text-heading font-semibold tracking-tight text-ink">EFK</p>
        <nav aria-label="Factories" className="flex flex-col gap-1">
          <p className="m-0 px-2 text-caption text-ink-2">Factories</p>
          {factories.map((f) => (
            <a key={f.id} href={f.disabled ? undefined : f.href} aria-current={f.id === current ? "page" : undefined} aria-disabled={f.disabled || undefined} className={item(f.id === current)}>
              <span title={f.name} className="min-w-0 flex-1 truncate">{f.name}</span>
              {f.needsYou ? <Badge tone="human">{f.needsYou}</Badge> : null}
            </a>
          ))}
        </nav>
        <nav aria-label="Views" className="flex flex-col gap-1">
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
        </nav>
        <section aria-label="Factory status" className="mt-auto flex flex-col gap-2 rounded-lg bg-card p-3 shadow-1">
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
          <NotificationsToggle enabled={notify} onToggle={() => setNotify(!notify)} />
          <ThemeToggle preference={preference} onCycle={cycle} />
        </section>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col gap-6 relative overflow-y-auto p-6 *:shrink-0">
        <div data-tauri-drag-region aria-hidden="true" className="hidden mac:block h-10 shrink-0 sticky -top-6 z-10 -mx-6 -mt-6 bg-canvas" />
        {children}
      </main>
    </div>
  );
}
