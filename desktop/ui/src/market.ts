// Marketplace: the argv and typed shapes for `efk pack`, and the query options the screens share.
// Pure: no React. The pack rules (limits, validation, the audit scan) live in efk (internal/market).
import type { Call } from "./actions";

export type PackEntry = { id: string; name: string; summary: string; author: string; workflows: number; sha256: string };
export type PackStep = { do: string; inputs?: string[]; outputs?: string[]; tool?: string; human_decides?: boolean };
export type PackWorkflow = { id: string; name: string; trigger: string; schedule?: string; steps: PackStep[]; checked_by?: string; done_when: string; ships_to?: string };
export type Pack = { schema: 1; id: string; name: string; summary: string; author?: string; goals: string[]; constraints?: string[]; never_without_me?: string[]; workflows: PackWorkflow[] };

/** Same rule as Go market.idRe and Rust Val::PackId. */
export const validPackId = (id: string) => /^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$/.test(id);

export const MARKET_ARGV = {
  list: () => ["pack", "list"],
  show: (id: string) => ["pack", "show", id],
  install: (id: string) => ["pack", "install", id],
  export: () => ["pack", "export"],
  publish: () => ["pack", "publish", "--stdin"],
};

export const listPacks = async (call: Call) => ((await call("market_action", { argv: MARKET_ARGV.list() })) as { registry: string; packs: PackEntry[] }).packs;
export const showPack = async (call: Call, id: string) => (await call("market_action", { argv: MARKET_ARGV.show(id) })) as { entry: PackEntry; pack: Pack };

export const packQueryOptions = (call: Call) => ({ queryKey: ["packs"] as const, queryFn: () => listPacks(call), retry: 0, staleTime: 5 * 60_000 });
export const packPageQueryOptions = (call: Call, id: string) => ({ queryKey: ["pack", id] as const, queryFn: () => showPack(call, id), retry: 0 });

/** Pack JSON for publish: the export draft with the human's id, name and summary; UTF-8 bytes ≤ 64 KB. */
export function packBody(draft: Pack, edits: { id: string; name: string; summary: string }): string {
  return JSON.stringify({ ...draft, id: edits.id.trim(), name: edits.name.trim(), summary: edits.summary.trim() }, null, 2) + "\n";
}

export const PACK_MAX_BYTES = 64 << 10;
export const packBytes = (s: string) => new TextEncoder().encode(s).length;
