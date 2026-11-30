import { diffSnapshots, toNotification, type Snapshot } from "./notify";
import { isUsable, type FactoryRow, factoryName } from "./factories";
import type { Overview } from "./overview";

export type Unlisten = () => void;
export type NotifyDeps = {
  isPermissionGranted(): Promise<boolean>;
  requestPermission(): Promise<"granted" | "denied" | "default">;
  send(n: { title: string; body: string }): void;
  onAction?: (handler: () => void) => Promise<Unlisten>;
  focusWindow(): Promise<void>;
};
export type Notifier = { push(next: Snapshot): Promise<void>; reset(): void; start(): Promise<void>; dispose(): void };

/**
 * Whether to listen for notification clicks. On macOS a listener makes tauri-plugin-notification 2.8.1 send every
 * notification through `show_tracked`, which parks one native thread per notification until the user clicks it
 * (desktop.rs show_tracked → notify-rust wait_for_action). Unclicked notifications piled up 91 threads and ~50 % CPU
 * in one evening. macOS Notification Center brings the app forward on a click by itself, so no listener there.
 */
export const tracksNotificationClicks = (userAgent: string): boolean => !/Macintosh|Mac OS X/.test(userAgent);

export function createNotifier(deps: NotifyDeps): Notifier {
  let prev: Snapshot | undefined;
  let granted: boolean | undefined;
  let permission: Promise<boolean> | undefined;
  let unlisten: Unlisten | undefined;
  let starting: Promise<void> | undefined;
  let disposed = false;

  const ensurePermission = (): Promise<boolean> => {
    permission ??= (async () => {
      try {
        if (await deps.isPermissionGranted()) return true;
        return (await deps.requestPermission()) === "granted";
      } catch {
        return false;
      }
    })();
    return permission;
  };

  return {
    async push(next) {
      const transitions = diffSnapshots(prev, next);
      prev = next;
      if (transitions.length === 0) return;
      granted = await ensurePermission();
      if (!granted) return;
      for (const t of transitions) deps.send(toNotification(t));
    },
    reset() {
      prev = undefined;
    },
    start() {
      if (starting) return starting;
      disposed = false;
      const listen = deps.onAction;
      if (!listen) return (starting = Promise.resolve());
      starting = listen(() => void deps.focusWindow().catch(() => undefined)).then(
        (u) => {
          if (disposed) u();
          else unlisten = u;
        },
        () => undefined,
      );
      return starting;
    },
    dispose() {
      disposed = true;
      unlisten?.();
      unlisten = undefined;
      starting = undefined;
    },
  };
}

/** Browser preview has no Tauri plugins: no notifier, and the deps factory is never called. */
export function notifierFor(tauri: boolean, buildDeps: () => NotifyDeps): Notifier | null {
  return tauri ? createNotifier(buildDeps()) : null;
}

/** Snapshot of usable factories that have overview data; others are omitted. */
export function buildSnapshot(rows: FactoryRow[], results: { data?: Overview }[]): Snapshot {
  const snap: Snapshot = new Map();
  rows.forEach((r, i) => {
    const overview = results[i]?.data;
    if (isUsable(r) && overview) snap.set(r.id, { name: factoryName(r), overview });
  });
  return snap;
}

/** Setting gate: off clears the stored snapshot and never reaches push (no permission prompt, no send). */
export async function pushIfEnabled(n: Notifier, enabled: boolean, next: Snapshot): Promise<void> {
  if (!enabled) return n.reset();
  await n.push(next);
}
