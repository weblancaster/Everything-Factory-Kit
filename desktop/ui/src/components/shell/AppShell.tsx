import { createContext, useContext, type ReactNode } from "react";
import { type LucideIcon, Activity, Bell, BellOff, Bot, Moon, Sun, SunMoon, CalendarClock, Globe, HeartPulse, Inbox, Info, LayoutGrid, Plus, Power, Server, Settings, Store, Workflow } from "lucide-react";
import { IconButton } from "@/components/ds/IconButton";
import { useThemePreference, THEME_LABEL, type ThemePreference } from "@/theme";
import { useNotifyEnabled } from "@/notifySetting";
import { Badge } from "@/components/ds/Badge";
import { BrandMark } from "@/components/ds/BrandMark";
import { cn } from "@/lib/utils";
import type { OverviewResources } from "@/overview";
import { resourceRows, type ResourceRow } from "@/resources";

export type ShellFactory = { id: string; name: string; needsYou: number | null; href: string; disabled?: boolean };
export type ShellView = { id: "inbox" | "pipeline" | "routines" | "activity" | "health" | "settings"; label: string; href: string; count?: number };
export type ShellControls = {
  daemon: "running" | "stopped" | "not_installed" | "unknown";
  killswitch: boolean | null;
  /** Sidebar autonomy badge text (`1 plan` / `Off`); null/absent hides the row (older efk). */
  autonomy?: string | null;
  /** Payload daemon.resources; null/absent hides the Resources group (older efk, Windows). */
  resources?: OverviewResources | null;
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

/**
 * One status-card line: fixed h-8 so badge rows and icon-button rows share one rhythm. The label truncates
 * before the right slot shrinks, so a badge never spills past the card edge.
 */
function StatusRow({ id, icon: I, label, children }: { id: string; icon: LucideIcon; label: string; children: ReactNode }) {
  return (
    <div data-status-row={id} className="flex h-8 min-w-0 items-center gap-2 text-label">
      <I aria-hidden="true" className="stroke-icon size-4 shrink-0" />
      <span className="min-w-0 truncate">{label}</span>
      {children}
    </div>
  );
}

/** Right slot for an IconButton: -mr-2 puts the 16px glyph on the same right edge as the badges above. */
const ICON_SLOT = "ml-auto shrink-0 -mr-2";
const BADGE_SLOT = "ml-auto shrink-0";

export function ThemeToggle({ preference, onCycle }: { preference: ThemePreference; onCycle: () => void }) {
  return (
    <StatusRow id="theme" icon={SunMoon} label="Theme">
      <span className={ICON_SLOT}><IconButton size="sm" variant="ghost" label={`Theme: ${THEME_LABEL[preference]}. Click to change.`} icon={THEME_ICON[preference]} onClick={onCycle} /></span>
    </StatusRow>
  );
}

export function NotificationsToggle({ enabled, onToggle }: { enabled: boolean; onToggle: () => void }) {
  return (
    <StatusRow id="notifications" icon={Bell} label="Notifications">
      <span className={ICON_SLOT}><IconButton size="sm" variant="ghost" label={`Notifications: ${enabled ? "On" : "Off"}. Click to change.`} icon={enabled ? <Bell aria-hidden="true" /> : <BellOff aria-hidden="true" />} onClick={onToggle} /></span>
    </StatusRow>
  );
}

export type ShellActions = {
  onNewFactory?: () => void;
  /** Remote mode: why New factory is unavailable; the sidebar row shows disabled, described by this. */
  newFactoryNote?: string;
  onAbout?: () => void;
  /** Opens the Connection dialog (Tauri only). */
  onConnection?: () => void;
  /** Connection row text: `This computer`, or the remote hostname. */
  connectionLabel?: string;
  /** Remote mode: the row carries an accent `Remote` badge, since every action targets another computer. */
  connectionRemote?: boolean;
};
/** App-level sidebar actions (New factory, About, Connection), provided once by OverviewScreen for every AppShell. */
export const ShellActionsContext = createContext<ShellActions>({});

const ALL_FACTORIES_HREF = "#factories";

/**
 * Sidebar + main column. `current` null = no factory selected (All factories): no Views nav and no per-factory
 * status rows; the app-level rows (Notifications, Theme, About) always render.
 */
export function AppShell({ factories, current = null, page = "factories", views, view, controls, onNewFactory, newFactoryNote, onAbout, onConnection, connectionLabel, connectionRemote, children }: {
  factories: ShellFactory[];
  current?: string | null;
  /** The global page shown when no factory is selected: All factories (default) or the Marketplace. */
  page?: "factories" | "marketplace";
  views?: ShellView[];
  view?: ShellView["id"];
  controls?: ShellControls | null;
  children: ReactNode;
} & ShellActions) {
  const ctx = useContext(ShellActionsContext);
  const newFactory = onNewFactory ?? ctx.onNewFactory;
  const note = newFactoryNote ?? ctx.newFactoryNote;
  const about = onAbout ?? ctx.onAbout;
  const connection = onConnection ?? ctx.onConnection;
  const label = connectionLabel ?? ctx.connectionLabel ?? "This computer";
  const remote = connectionRemote ?? ctx.connectionRemote ?? false;
  const [preference, cycle] = useThemePreference();
  const [notify, setNotify] = useNotifyEnabled();
  return (
    <div className="relative flex h-screen overflow-hidden bg-canvas text-ink">
      <aside aria-label="Sidebar" className="flex w-56 shrink-0 flex-col gap-6 overflow-hidden border-r border-line bg-panel p-4">
        <div data-tauri-drag-region aria-hidden="true" className="hidden mac:block h-10 shrink-0 -mx-4 -mt-4" />
        <BrandMark />
        {/* Only the navs scroll: the status card stays pinned at full width, so a scrollbar never squeezes its rows.
            -my-1/py-1 leave 4px (focus width + offset) so the first/last item's focus ring and shadow are not clipped. */}
        <div data-sidebar-scroll className="-mx-4 -my-1 flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 py-1">
          <nav aria-label="Factories" className="flex flex-col gap-1">
            <a href={ALL_FACTORIES_HREF} aria-current={current === null && page !== "marketplace" ? "page" : undefined} className={item(current === null && page !== "marketplace")}>
              <LayoutGrid aria-hidden="true" className="stroke-icon size-4" />
              <span className="flex-1">All factories</span>
            </a>
            <a href="#marketplace" aria-current={current === null && page === "marketplace" ? "page" : undefined} className={item(current === null && page === "marketplace")}>
              <Store aria-hidden="true" className="stroke-icon size-4" />
              <span className="flex-1">Marketplace</span>
            </a>
            {newFactory ? (
              <button type="button" onClick={newFactory} className={cn(item(false), "w-full text-left")}>
                <Plus aria-hidden="true" className="stroke-icon size-4" />
                <span className="flex-1">New factory</span>
              </button>
            ) : note ? (
              <>
                <button type="button" disabled title={note} aria-describedby="new-factory-note" className={cn(item(false), "w-full text-left disabled:cursor-not-allowed disabled:opacity-50")}>
                  <Plus aria-hidden="true" className="stroke-icon size-4" />
                  <span className="flex-1">New factory</span>
                </button>
                <span id="new-factory-note" className="sr-only">{note}</span>
              </>
            ) : null}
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
        </div>
        <section aria-label="Factory status" className="flex shrink-0 flex-col rounded-lg bg-card px-3 py-1.5 shadow-1">
          {controls && (
            <>
              <FactoryControls controls={controls} />
              <div data-status-divider aria-hidden="true" className="my-1.5 h-px shrink-0 bg-line" />
            </>
          )}
          <NotificationsToggle enabled={notify} onToggle={() => setNotify(!notify)} />
          <ThemeToggle preference={preference} onCycle={cycle} />
          {about && (
            <button type="button" data-status-row="about" onClick={about} className="flex h-8 min-w-0 items-center gap-2 rounded-md text-left text-label text-ink hover:text-ink-2 focus-visible:outline-2 focus-visible:outline-focus">
              <Info aria-hidden="true" className="stroke-icon size-4 shrink-0" />
              <span className="min-w-0 truncate">About</span>
            </button>
          )}
          {connection && (
            <button type="button" data-status-row="connection" onClick={connection} title={`Connection: ${label}`} className="flex h-8 min-w-0 items-center gap-2 rounded-md text-left text-label text-ink hover:text-ink-2 focus-visible:outline-2 focus-visible:outline-focus">
              <Globe aria-hidden="true" className="stroke-icon size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {remote && <Badge tone="accent">Remote</Badge>}
            </button>
          )}
          {controls && <ResourcesGroup rows={resourceRows(controls.resources, controls.daemon)} />}
        </section>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col gap-6 relative overflow-y-auto p-6 *:shrink-0">
        <div data-tauri-drag-region aria-hidden="true" className="hidden mac:block h-10 shrink-0 sticky -top-6 z-10 -mx-6 -mt-6 bg-canvas" />
        {children}
      </main>
    </div>
  );
}

/**
 * Last in the card, after a second divider: caption-size value rows in a <dl>. Rows carry data-resource-row (not
 * data-status-row): they are passive values, not h-8 controls. No rows → no group and no divider.
 */
function ResourcesGroup({ rows }: { rows: ResourceRow[] }) {
  if (rows.length === 0) return null;
  return (
    <>
      <div data-status-divider aria-hidden="true" className="my-1.5 h-px shrink-0 bg-line" />
      <p className="m-0 text-caption text-ink-2">Resources</p>
      <dl aria-label="Resources" className="m-0 flex flex-col gap-0.5 pt-1 pb-1">
        {rows.map((r) => (
          <div key={r.id} data-resource-row={r.id} title={r.title} className="flex min-w-0 items-baseline gap-2 text-caption">
            <dt className="min-w-0 truncate text-ink-2">{r.label}</dt>
            <dd className="m-0 ml-auto shrink-0 tabular-nums text-ink">
              {r.aria ? <><span aria-hidden="true">{r.value}</span><span className="sr-only">{r.aria}</span></> : r.value}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

/** Per-factory status rows; absent when no factory is selected. */
function FactoryControls({ controls }: { controls: ShellControls }) {
  return (
    <>
      <StatusRow id="daemon" icon={Server} label="Daemon"><span className={BADGE_SLOT}>{DAEMON[controls.daemon]}</span></StatusRow>
      <StatusRow id="killswitch" icon={Power} label="Killswitch">
        <span className={BADGE_SLOT}>{controls.killswitch === null ? <Badge>Unknown</Badge> : controls.killswitch ? <Badge tone="bad" dot>On</Badge> : <Badge tone="ok" dot>Off</Badge>}</span>
      </StatusRow>
      {controls.autonomy != null && (
        <StatusRow id="autonomy" icon={Bot} label="Autonomy">
          <span className={BADGE_SLOT}>{controls.autonomy === "Off" ? <Badge>Off</Badge> : <Badge tone="accent">{controls.autonomy}</Badge>}</span>
        </StatusRow>
      )}
    </>
  );
}
