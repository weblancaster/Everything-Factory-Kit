// Marketplace: the argv and typed shapes for `efk pack`, and the query options the screens share.
// Pure: no React. The pack rules (limits, validation, the audit scan) live in efk (internal/market).
import type { Call } from "./actions";

export type ContactKind = "github" | "x" | "website" | "email";
export type PackAuthor = { kind: ContactKind; value: string };
export type PackEntry = { id: string; name: string; summary: string; author: PackAuthor; workflows: number; sha256: string };
export type PackStep = { do: string; inputs?: string[]; outputs?: string[]; tool?: string; human_decides?: boolean };
export type PackWorkflow = { id: string; name: string; trigger: string; schedule?: string; steps: PackStep[]; checked_by?: string; done_when: string; ships_to?: string };
export type Pack = { schema: 2; id: string; name: string; summary: string; author?: PackAuthor; goals: string[]; constraints?: string[]; never_without_me?: string[]; workflows: PackWorkflow[] };

/** Same rule as Go market.idRe and Rust Val::PackId. */
export const validPackId = (id: string) => /^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$/.test(id);

/** Same rules as Go internal/market contactRe, the relay (site/api/packs.mjs) and the registry's check-pack.sh. */
export const CONTACT_RE: Record<ContactKind, RegExp> = {
  github: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/,
  x: /^[A-Za-z0-9_]{1,15}$/,
  website: /^https:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~%!$&'()*+,;=:@/-]*)?$/,
  email: /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/,
};
export const CONTACT_KINDS: { kind: ContactKind; label: string; placeholder: string; error: string }[] = [
  { kind: "github", label: "GitHub username", placeholder: "alice", error: "Enter a GitHub username (letters, digits and dashes)." },
  { kind: "x", label: "X handle", placeholder: "alice", error: "Enter an X handle: up to 15 letters, digits or _." },
  { kind: "website", label: "Website", placeholder: "https://alice.dev", error: "Enter an address that starts with https://." },
  { kind: "email", label: "Email", placeholder: "alice@example.com", error: "Enter an email address." },
];
/** Trims, and drops one leading @ from a GitHub or X value. */
export const normalizeContact = (a: PackAuthor): PackAuthor => {
  const v = a.value.trim();
  return { kind: a.kind, value: (a.kind === "github" || a.kind === "x") && v.startsWith("@") ? v.slice(1) : v };
};
export const validContact = (a: PackAuthor) => { const n = normalizeContact(a); return n.value.length <= 200 && CONTACT_RE[n.kind].test(n.value); };
/** How the app shows an author: "@alice on GitHub", "@alice on X", "alice.dev", "alice@example.com". */
export function authorLabel(a: PackAuthor): string {
  if (a.kind === "github") return `@${a.value} on GitHub`;
  if (a.kind === "x") return `@${a.value} on X`;
  if (a.kind === "website") { try { return new URL(a.value).host; } catch { return a.value; } }
  return a.value;
}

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

/** Pack JSON for publish: the export draft with the human's id, name, summary and contact; UTF-8 bytes ≤ 64 KB. */
export function packBody(draft: Pack, edits: { id: string; name: string; summary: string; author: PackAuthor }): string {
  return JSON.stringify({ ...draft, id: edits.id.trim(), name: edits.name.trim(), summary: edits.summary.trim(), author: normalizeContact(edits.author) }, null, 2) + "\n";
}

export const PACK_MAX_BYTES = 64 << 10;
export const packBytes = (s: string) => new TextEncoder().encode(s).length;
