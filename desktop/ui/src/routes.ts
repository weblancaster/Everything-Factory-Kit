// Hash routes for the desktop app. Pure: no window access except via the storage helpers.
import { STAGE_IDS, type StageId } from "./overview";
import { isUsable, type FactoryRow } from "./factories";

export type AppRoute =
  | { kind: "gallery" }
  | { kind: "default" }
  | { kind: "factories" }
  | { kind: "overview"; id: string | null }
  | { kind: "board"; id: string | null; stage: StageId | null }
  | { kind: "routines"; id: string | null };

/** Resolved route: ids are always a usable registry id; `notice` flags an unknown id that was redirected. */
export type Resolved =
  | { kind: "factories"; notice: boolean }
  | { kind: "overview"; id: string }
  | { kind: "board"; id: string; stage: StageId | null }
  | { kind: "routines"; id: string };

function stageOf(query: string): StageId | null {
  const id = query.match(/(?:^|&)stage=([a-z_]+)/)?.[1];
  return id && (STAGE_IDS as readonly string[]).includes(id) ? (id as StageId) : null;
}

function decode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

export function parseRoute(hash: string): AppRoute {
  const h = hash.replace(/^#/, "");
  const q = h.indexOf("?");
  const path = q < 0 ? h : h.slice(0, q);
  const query = q < 0 ? "" : h.slice(q + 1);
  if (path === "gallery") return { kind: "gallery" };
  if (path === "factories") return { kind: "factories" };
  if (path === "overview") return { kind: "overview", id: null };
  if (path === "board") return { kind: "board", id: null, stage: stageOf(query) };
  if (path === "routines") return { kind: "routines", id: null };
  const m = path.match(/^f\/([^/]+)\/(overview|board|routines)$/);
  if (m) {
    const id = decode(m[1]);
    if (id === null || id === "") return { kind: "factories" };
    if (m[2] === "routines") return { kind: "routines", id };
    return m[2] === "board" ? { kind: "board", id, stage: stageOf(query) } : { kind: "overview", id };
  }
  return { kind: "default" };
}

export const factoriesHash = "#factories";
export const overviewHash = (id: string) => `#f/${encodeURIComponent(id)}/overview`;
export const routinesHash = (id: string) => `#f/${encodeURIComponent(id)}/routines`;
export const boardHashFor = (id: string, stage: StageId) => `#f/${encodeURIComponent(id)}/board?stage=${stage}`;

/** Same view, another factory (the board keeps its stage). */
export function switchHash(route: Resolved, id: string): string {
  if (route.kind === "routines") return routinesHash(id);
  return route.kind === "board" && route.stage ? boardHashFor(id, route.stage) : overviewHash(id);
}

/**
 * Picks the screen. No hash: exactly one usable factory → its overview, otherwise All factories.
 * Legacy `#overview`/`#board` use the last-selected factory when still usable, else the first usable.
 */
export function resolveRoute(route: Exclude<AppRoute, { kind: "gallery" }>, rows: FactoryRow[], last: string | null): Resolved {
  const usable = rows.filter(isUsable);
  if (route.kind === "factories") return { kind: "factories", notice: false };
  if (route.kind === "default") return usable.length === 1 ? { kind: "overview", id: usable[0].id } : { kind: "factories", notice: false };
  let id = route.id;
  if (id === null) {
    id = usable.find((r) => r.id === last)?.id ?? usable[0]?.id ?? null;
    if (id === null) return { kind: "factories", notice: false };
  } else if (!usable.some((r) => r.id === id)) {
    return { kind: "factories", notice: true };
  }
  if (route.kind === "routines") return { kind: "routines", id };
  return route.kind === "board" ? { kind: "board", id, stage: route.stage } : { kind: "overview", id };
}

export const LAST_FACTORY_KEY = "efk.desktop.lastFactory";

type Store = Pick<Storage, "getItem" | "setItem">;
const defaultStore = (): Store | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

export function readLastFactory(store: Store | null = defaultStore()): string | null {
  try {
    return store?.getItem(LAST_FACTORY_KEY) ?? null;
  } catch {
    return null;
  }
}

export function writeLastFactory(id: string, store: Store | null = defaultStore()): void {
  try {
    store?.setItem(LAST_FACTORY_KEY, id);
  } catch {
    // storage blocked or full: remembering is best-effort
  }
}
