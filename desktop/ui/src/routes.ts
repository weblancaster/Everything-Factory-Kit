// Hash routes for the desktop app. Pure: no window access except via the storage helpers.
import { STAGE_IDS, type StageId } from "./overview";
import { isUsable, type FactoryRow } from "./factories";
import { validPackId } from "./market";

/** The list a detail page was opened from; Previous / Next walk it. `none`: no list (Back only). */
export type DetailFrom = { list: "board"; stages: StageId[] } | { list: "plan"; planId: string } | { list: "inbox" } | { list: "none" };
/** A page: a task (full task id), a plan (bare plan id) or a Needs-you decision with no task or plan (its overview id). */
export type DetailTarget = { type: "task" | "plan" | "decision"; id: string };
export const NO_LIST: DetailFrom = { list: "none" };

export type AppRoute =
  | { kind: "gallery" }
  | { kind: "default" }
  | { kind: "factories" }
  /** The global Marketplace: the list (`pack` null) or one pack page. */
  | { kind: "marketplace"; pack: string | null }
  | { kind: "inbox"; id: string | null }
  | { kind: "activity"; id: string | null }
  | { kind: "health"; id: string | null }
  | { kind: "board"; id: string | null; stages: StageId[] }
  | { kind: "routines"; id: string | null }
  | { kind: "settings"; id: string | null }
  | { kind: "detail"; id: string | null; target: DetailTarget; from: DetailFrom };

/** Resolved route: ids are always a usable registry id; `notice` flags an unknown id that was redirected. */
export type Resolved =
  | { kind: "factories"; notice: boolean }
  | { kind: "inbox"; id: string }
  | { kind: "activity"; id: string }
  | { kind: "health"; id: string }
  | { kind: "board"; id: string; stages: StageId[] }
  | { kind: "routines"; id: string }
  | { kind: "settings"; id: string }
  | { kind: "detail"; id: string; target: DetailTarget; from: DetailFrom };

/** Selected stages from `stage=a,b` (a legacy single `stage=a` is the same shape); unknown ids dropped, STAGE_IDS order, [] = all. */
export function stagesOf(query: string): StageId[] {
  const raw = query.match(/(?:^|&)stage=([a-z_,]*)/)?.[1] ?? "";
  const want = raw.split(",");
  return STAGE_IDS.filter((id) => want.includes(id));
}

function decode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** `from=board[&stage=a,b]`, `from=plan&plan=<id>`, `from=inbox`; anything else is no list. */
export function fromOf(query: string): DetailFrom {
  const from = query.match(/(?:^|&)from=([a-z]+)(?:&|$)/)?.[1];
  if (from === "board") return { list: "board", stages: stagesOf(query) };
  if (from === "inbox") return { list: "inbox" };
  if (from === "plan") {
    const raw = query.match(/(?:^|&)plan=([^&]*)/)?.[1];
    const planId = raw === undefined ? null : decode(raw);
    return planId ? { list: "plan", planId } : NO_LIST;
  }
  return NO_LIST;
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
  if (path === "marketplace") return { kind: "marketplace", pack: null };
  const mk = path.match(/^marketplace\/([^/]+)$/);
  if (mk) {
    const id = decode(mk[1]);
    return id && validPackId(id) ? { kind: "marketplace", pack: id } : { kind: "marketplace", pack: null };
  }
  const d = path.match(/^(?:f\/([^/]+)\/)?(task|plan|decision)\/([^/]+)$/);
  if (d) {
    const id = d[1] === undefined ? null : decode(d[1]);
    const tid = decode(d[3]);
    if ((d[1] !== undefined && !id) || !tid) return { kind: "factories" };
    return { kind: "detail", id, target: { type: d[2] as DetailTarget["type"], id: tid }, from: fromOf(query) };
  }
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
export const marketplaceHash = (pack?: string) => (pack ? `#marketplace/${encodeURIComponent(pack)}` : "#marketplace");
export const inboxHash = (id: string) => `#f/${encodeURIComponent(id)}/inbox`;
/** Legacy alias: the factory home is the inbox. */
export const overviewHash = inboxHash;
export const activityHash = (id: string) => `#f/${encodeURIComponent(id)}/activity`;
export const healthHash = (id: string) => `#f/${encodeURIComponent(id)}/health`;
export const settingsHash = (id: string) => `#f/${encodeURIComponent(id)}/settings`;
export const routinesHash = (id: string) => `#f/${encodeURIComponent(id)}/routines`;
export const boardHashFor = (id: string, stages: StageId | readonly StageId[]) => {
  const list = typeof stages === "string" ? [stages] : stages;
  return `#f/${encodeURIComponent(id)}/board${list.length ? `?stage=${list.join(",")}` : ""}`;
};
const fromQuery = (from: DetailFrom): string =>
  from.list === "board" ? `?from=board${from.stages.length ? `&stage=${from.stages.join(",")}` : ""}`
  : from.list === "plan" ? `?from=plan&plan=${encodeURIComponent(from.planId)}`
  : from.list === "inbox" ? "?from=inbox"
  : "";
export const detailHash = (id: string, t: DetailTarget, from: DetailFrom = NO_LIST) =>
  `#f/${encodeURIComponent(id)}/${t.type}/${encodeURIComponent(t.id)}${fromQuery(from)}`;
/** Browser-preview page hash (no factory id), keeping the fixture `state`. */
export function previewDetailHash(t: DetailTarget, from: DetailFrom, state: string): string {
  const q = fromQuery(from);
  return `#${t.type}/${encodeURIComponent(t.id)}${q}${state ? `${q ? "&" : "?"}state=${state}` : ""}`;
}

/** Same view, another factory (the board keeps its stage). */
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
  // The Marketplace is a global page: no factory is selected (the shell renders it before resolving).
  if (route.kind === "factories" || route.kind === "marketplace") return { kind: "factories", notice: false };
  if (route.kind === "default") return usable.length === 1 ? { kind: "inbox", id: usable[0].id } : { kind: "factories", notice: false };
  let id = route.id;
  if (id === null) {
    id = usable.find((r) => r.id === last)?.id ?? usable[0]?.id ?? null;
    if (id === null) return { kind: "factories", notice: false };
  } else if (!usable.some((r) => r.id === id)) {
    return { kind: "factories", notice: true };
  }
  if (route.kind === "board") return { kind: "board", id, stages: route.stages };
  if (route.kind === "detail") return { kind: "detail", id, target: route.target, from: route.from };
  return { kind: route.kind, id };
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
