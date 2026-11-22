import { useSyncExternalStore } from "react";

export const NOTIFY_KEY = "efk.notifications";

type Store = Pick<Storage, "getItem" | "setItem">;
type Unlisten = () => void;

function defaultStore(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Missing, unreadable or unknown value is on. */
export function readNotifyEnabled(store: Store | null = defaultStore()): boolean {
  try {
    return store?.getItem(NOTIFY_KEY) !== "off";
  } catch {
    return true;
  }
}

export function writeNotifyEnabled(v: boolean, store: Store | null = defaultStore()): void {
  try {
    store?.setItem(NOTIFY_KEY, v ? "on" : "off");
  } catch {
    // storage blocked or full: remembering is best-effort
  }
}

export type NotifySettingStore = { get(): boolean; set(v: boolean): void; subscribe(listener: () => void): Unlisten };

export function createNotifySettingStore(store: Store | null = defaultStore()): NotifySettingStore {
  let value = readNotifyEnabled(store);
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  const onStorage = (e: StorageEvent) => {
    if (e.key !== NOTIFY_KEY) return;
    const next = readNotifyEnabled(store);
    if (next === value) return;
    value = next;
    emit();
  };
  return {
    get: () => value,
    set(v) {
      value = v;
      writeNotifyEnabled(v, store);
      emit();
    },
    subscribe(listener) {
      if (listeners.size === 0 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
      };
    },
  };
}

export const notifySetting = createNotifySettingStore();

export function useNotifyEnabled(): [boolean, (v: boolean) => void] {
  // getServerSnapshot is required: AppShell is rendered with react-dom/server in tests.
  const enabled = useSyncExternalStore(notifySetting.subscribe, notifySetting.get, notifySetting.get);
  return [enabled, notifySetting.set];
}
