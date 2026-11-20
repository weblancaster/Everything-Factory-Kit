// Hash routes for the desktop app. Pure: no window access except via the storage helpers.
import { STAGE_IDS, type StageId } from "./overview";
import { isUsable, type FactoryRow } from "./factories";

export type AppRoute =
  | { kind: "gallery" }
  | { kind: "default" }
  | { kind: "factories" }
  | { kind: "inbox"; id: string | null }
  | { kind: "activity"; id: string | null }
  | { kind: "health"; id: string | null }
  | { kind: "board"; id: string | null; stages: StageId[] }
  | { kind: "routines"; id: string | null }
  | { kind: "settings"; id: string | null };

/** Resolved route: ids are always a usable registry id; `notice` flags an unknown id that was redirected. */
export type Resolved =
  | { kind: "factories"; notice: boolean }
  | { kind: "inbox"; id: string }
  | { kind: "activity"; id: string }
  | { kind: "health"; id: string }
  | { kind: "board"; id: string; stages: StageId[] }
  | { kind: "routines"; id: string }
  | { kind: "settings"; id: string };

/** Stage ids from `stage=a,b` (or legacy `stage=a`): unknown dropped, deduped, STAGE_IDS order. Empty = all stages. */
export function stagesOf(query: string): StageId[] {
  const raw = query.match(/(?:^|[?&])stage=([^&]*)/)?.[1] ?? "";
  const want = new Set(raw.split(","));
  return STAGE_IDS.filter((id) => want.has(id));
}

/** `?stage=a,b` suffix (canonical order); empty string when the selection is empty. */
export function stageQuery(stages: StageId | readonly StageId[] | null | undefined): string {
  const want = new Set(typeof stages === "string" ? [stages] : (stages ?? []));
  const list = STAGE_IDS.filter((id) => want.has(id));
  return list.length ? `?stage=${list.join(",")}` : "";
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
  if (path === "overview" || path === "inbox") return { kind: "inbox", id: null };
  if (path === "activity" || path === "health") return { kind: path, id: null };
  if (path === "board") return { kind: "board", id: null, stages: stagesOf(query) };
  if (path === "routines") return { kind: "routines", id: null };
  if (path === "settings") return { kind: "settings", id: null };
  const m = path.match(/^f\/([^/]+)\/(overview|board|inbox|activity|health|routines|settings)$/);
  if (m) {
    const id = decode(m[1]);
    if (id === null || id === "") return { kind: "factories" };
    if (m[2] === "board") return { kind: "board", id, stages: stagesOf(query) };
    if (m[2] === "routines") return { kind: "routines", id };
    if (m[2] === "settings") return { kind: "settings", id };
    return { kind: m[2] === "activity" || m[2] === "health" ? m[2] : "inbox", id };
  }
  return { kind: "default" };
}

export const factoriesHash = "#factories";
export const inboxHash = (id: string) => `#f/${encodeURIComponent(id)}/inbox`;
/** Legacy alias: the factory home is the inbox. */
export const overviewHash = inboxHash;
export const activityHash = (id: string) => `#f/${encodeURIComponent(id)}/activity`;
export const healthHash = (id: string) => `#f/${encodeURIComponent(id)}/health`;
export const settingsHash = (id: string) => `#f/${encodeURIComponent(id)}/settings`;
export const routinesHash = (id: string) => `#f/${encodeURIComponent(id)}/routines`;
export const boardHashFor = (id: string, stages: StageId | readonly StageId[]) => `#f/${encodeURIComponent(id)}/board${stageQuery(stages)}`;

/** Same view, another factory (the board keeps its stage selection). */
export function switchHash(route: Resolved, id: string): string {
  if (route.kind === "routines") return routinesHash(id);
  if (route.kind === "settings") return settingsHash(id);
  return route.kind === "board" && route.stages.length ? boardHashFor(id, route.stages) : inboxHash(id);
}

/**
 * Picks the screen. No hash: exactly one usable factory → its overview, otherwise All factories.
 * Legacy `#overview`/`#board` use the last-selected factory when still usable, else the first usable.
 */
export function resolveRoute(route: Exclude<AppRoute, { kind: "gallery" }>, rows: FactoryRow[], last: string | null): Resolved {
  const usable = rows.filter(isUsable);
  if (route.kind === "factories") return { kind: "factories", notice: false };
  if (route.kind === "default") return usable.length === 1 ? { kind: "inbox", id: usable[0].id } : { kind: "factories", notice: false };
  let id = route.id;
  if (id === null) {
    id = usable.find((r) => r.id === last)?.id ?? usable[0]?.id ?? null;
    if (id === null) return { kind: "factories", notice: false };
  } else if (!usable.some((r) => r.id === id)) {
    return { kind: "factories", notice: true };
  }
  return route.kind === "board" ? { kind: "board", id, stages: route.stages } : { kind: route.kind, id };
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
