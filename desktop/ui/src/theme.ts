import { useEffect, useState } from "react";

export type ThemePreference = "system" | "light" | "dark";
export const THEME_KEY = "efk.theme";
export const THEME_LABEL: Record<ThemePreference, string> = { system: "System", light: "Light", dark: "Dark" };
const NEXT: Record<ThemePreference, ThemePreference> = { system: "light", light: "dark", dark: "system" };
export const nextPreference = (p: ThemePreference): ThemePreference => NEXT[p];

type Store = Pick<Storage, "getItem" | "setItem">;
type Query = { matches: boolean; addEventListener(t: "change", cb: () => void): void; removeEventListener(t: "change", cb: () => void): void };
type Env = { store: Store | null; query: Query | null; root: Pick<HTMLElement, "setAttribute"> | null };

const DARK_QUERY = "(prefers-color-scheme: dark)";

function defaultEnv(): Env {
  let store: Store | null = null;
  try {
    store = typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    store = null;
  }
  return {
    store,
    query: typeof matchMedia === "function" ? matchMedia(DARK_QUERY) : null,
    root: typeof document === "undefined" ? null : document.documentElement,
  };
}

/** Unreadable storage or an unknown value is "system". */
export function readPreference(store: Store | null = defaultEnv().store): ThemePreference {
  try {
    const v = store?.getItem(THEME_KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

export function writePreference(p: ThemePreference, store: Store | null = defaultEnv().store): void {
  try {
    store?.setItem(THEME_KEY, p);
  } catch {
    // storage blocked or full: remembering is best-effort
  }
}

export function resolveTheme(p: ThemePreference, query: Pick<Query, "matches"> | null): "light" | "dark" {
  return p === "system" ? (query?.matches ? "dark" : "light") : p;
}

/** Sets data-theme on <html> and, for "system", tracks OS changes. Returns an unsubscribe. */
export function applyTheme(p: ThemePreference, env: Env = defaultEnv()): () => void {
  const set = () => env.root?.setAttribute("data-theme", resolveTheme(p, env.query));
  set();
  if (p !== "system" || !env.query) return () => undefined;
  const q = env.query;
  q.addEventListener("change", set);
  return () => q.removeEventListener("change", set);
}

export function useThemePreference(): [ThemePreference, () => void] {
  const [pref, setPref] = useState<ThemePreference>(() => readPreference());
  useEffect(() => applyTheme(pref), [pref]);
  return [
    pref,
    () => {
      const n = nextPreference(pref);
      writePreference(n);
      setPref(n);
    },
  ];
}
