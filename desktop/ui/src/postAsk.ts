import { useSyncExternalStore } from "react";
import { boardHashFor } from "@/routes";

/** Per-factory `awaitingPostAsk` flag: set when a send succeeds, consumed by the first successful overview fetch after it. */
export class PostAskFlags {
  #set = new Set<string>();
  #listeners = new Set<() => void>();
  has = (factory: string) => this.#set.has(factory);
  set(factory: string) { this.#set.add(factory); this.#emit(); }
  clear(factory: string) { if (this.#set.delete(factory)) this.#emit(); }
  subscribe = (fn: () => void) => { this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #emit() { for (const fn of this.#listeners) fn(); }
}

export const postAskFlags = new PostAskFlags();

export function useAwaitingPostAsk(factory: string, flags: PostAskFlags = postAskFlags): boolean {
  return useSyncExternalStore(flags.subscribe, () => flags.has(factory), () => false);
}

type CacheLike = { removeQueries: (filters: { queryKey: readonly unknown[] }) => void };

/** Send succeeded: flag the factory, drop its cached overview (nothing stale left to render), return the board link target. */
export function onAskSent(flags: PostAskFlags, cache: CacheLike, factory: string): string {
  flags.set(factory);
  cache.removeQueries({ queryKey: ["overview", factory] });
  return boardHashFor(factory, "planning");
}

export type PostAskGate = { view: "loading" | "error" | "normal"; awaiting: boolean };

/**
 * What the board shows. While awaiting, no fetch has succeeded since the ask (the cache was emptied), so
 * no data means loading, or the error state when the fetch failed. Any data consumes the flag for good.
 */
export function postAskGate(awaiting: boolean, q: { hasData: boolean; failed: boolean }): PostAskGate {
  if (!awaiting || q.hasData) return { view: "normal", awaiting: false };
  return { view: q.failed ? "error" : "loading", awaiting: true };
}
