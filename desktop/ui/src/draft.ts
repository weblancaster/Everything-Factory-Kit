// Pure New request draft persistence, one draft per factory. The store is injected (same pattern as inbox.ts).
type DraftStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type RequestDraft = { text: string; planId: string; autonomous: boolean };
export const EMPTY_DRAFT: RequestDraft = { text: "", planId: "", autonomous: false };

export const NEW_REQUEST_DRAFT_KEY = (factory: string): string => `efk.desktop.newRequestDraft.${factory}`;

/** Missing key, invalid JSON, wrong version, wrong field types or a throwing store all read as the empty draft. */
export function readDraft(factory: string, store: DraftStore | null): RequestDraft {
  try {
    const raw = store?.getItem(NEW_REQUEST_DRAFT_KEY(factory));
    if (!raw) return EMPTY_DRAFT;
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || v.v !== 1) return EMPTY_DRAFT;
    if (typeof v.text !== "string" || typeof v.planId !== "string" || typeof v.autonomous !== "boolean") return EMPTY_DRAFT;
    return { text: v.text, planId: v.planId, autonomous: v.autonomous };
  } catch {
    return EMPTY_DRAFT;
  }
}

/** An empty draft removes the key; anything else is stored as `{v:1,...}`. */
export function writeDraft(factory: string, draft: RequestDraft, store: DraftStore | null): void {
  try {
    if (!store) return;
    if (draft.text.trim() === "" && draft.planId.trim() === "" && !draft.autonomous) {
      store.removeItem(NEW_REQUEST_DRAFT_KEY(factory));
      return;
    }
    store.setItem(NEW_REQUEST_DRAFT_KEY(factory), JSON.stringify({ v: 1, text: draft.text, planId: draft.planId, autonomous: draft.autonomous }));
  } catch {
    /* unavailable or full storage: the in-memory fields stay authoritative */
  }
}

export function clearDraft(factory: string, store: DraftStore | null): void {
  try {
    store?.removeItem(NEW_REQUEST_DRAFT_KEY(factory));
  } catch {
    /* ignore */
  }
}

export const hasDraft = (factory: string, store: DraftStore | null): boolean => readDraft(factory, store).text.trim() !== "";

/** The webview's localStorage, or null when absent or blocked (guarded like theme.ts). */
export function draftStore(): DraftStore | null {
  try {
    return typeof window === "undefined" || typeof window.localStorage === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
