import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { authorLabel, packPageQueryOptions, packQueryOptions, type PackEntry } from "@/market";
import { MarketplaceView, PackView, LiveMarketplace, filterPacks, MARKET_COPY } from "./Marketplace";
import { PREVIEW_ENTRIES, PREVIEW_PACKS, previewInvoke } from "./factories.fixtures";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const wrap = (n: React.ReactNode) => html(<QueryClientProvider client={new QueryClient()}>{n}</QueryClientProvider>);
const noop = () => undefined;

const ENTRIES: PackEntry[] = [
  { id: "weekly-newsletter", name: "Weekly newsletter", summary: "Drafts and checks a weekly email newsletter.", author: { kind: "github", value: "alice" }, workflows: 1, sha256: "a".repeat(64) },
  { id: "go-service", name: "Go service", summary: "Plans, builds, reviews.", author: { kind: "x", value: "efk" }, workflows: 2, sha256: "b".repeat(64) },
];

const recorder = (reply: unknown) => {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  return { calls, call: async (cmd: string, args?: Record<string, unknown>) => { calls.push([cmd, args]); return reply; } };
};

test("list rows show name, summary and by <contact> · N workflows (AC-13, AC-17)", () => {
  const out = html(<MarketplaceView packs={ENTRIES} onOpen={noop} />);
  expect(out).toContain(">Marketplace<");
  expect(out).toContain(esc(MARKET_COPY.subtitle));
  expect(out).toContain("Weekly newsletter");
  expect(out).toContain("Drafts and checks a weekly email newsletter.");
  expect(out).toContain("by @alice on GitHub · 1 workflow<");
  expect(out).toContain("by @efk on X · 2 workflows<");
  expect(out.match(/data-row-button/g)?.length).toBe(2);
  expect(out).toContain('placeholder="Filter packs"');
});

test("loading renders 3 skeleton rows", () => {
  const out = html(<MarketplaceView loading />);
  expect(out.match(/data-skeleton/g)?.length).toBe(3);
  expect(out).toContain('aria-busy="true"');
  expect(out).not.toContain("Filter packs");
});

test("offline error: title, remediation and Retry", () => {
  const remediation = "Check your internet connection and try again; the pack registry is https://github.com/weblancaster/efk-packs.";
  const out = html(<MarketplaceView error={{ code: "MARKET_UNREACHABLE", message: "dial tcp: lookup failed", remediation }} onRetry={noop} />);
  expect(out).toContain("Couldn&#x27;t reach the marketplace.");
  expect(out).toContain(remediation);
  expect(out).toContain(">Retry<");
  expect(html(<MarketplaceView error={{ code: "X", message: "plain message" }} />)).toContain("plain message");
});

test("empty registry", () => {
  const out = html(<MarketplaceView packs={[]} />);
  expect(out).toContain("No packs yet.");
  expect(out).toContain(esc(MARKET_COPY.emptyBody));
});

test("filter matches name, summary or author, case-insensitively; no match says so", () => {
  expect(filterPacks(ENTRIES, "NEWS").map((p) => p.id)).toEqual(["weekly-newsletter"]);
  expect(filterPacks(ENTRIES, "reviews").map((p) => p.id)).toEqual(["go-service"]);
  expect(filterPacks(ENTRIES, "EFK").map((p) => p.id)).toEqual(["go-service"]);
  expect(filterPacks(ENTRIES, "github").map((p) => p.id)).toEqual(["weekly-newsletter"]);
  expect(filterPacks(ENTRIES, "  ").length).toBe(2);
  const out = html(<MarketplaceView packs={ENTRIES} initialQuery="podcast" />);
  expect(out).toContain("No pack matches “podcast”.");
  expect(out).not.toContain("data-row-button");
});

test("pack page: PackContent headings, summary, author and Use this pack only when canUse (AC-14)", () => {
  const pack = PREVIEW_PACKS[0];
  const base = { entry: PREVIEW_ENTRIES[0], pack, onBack: noop, onUse: noop };
  const on = html(<PackView {...base} canUse />);
  for (const h of [">Goals<", ">Workflows<", "to Marketplace"]) expect(on).toContain(h);
  expect(on).toContain(esc(pack.summary));
  expect(on).toContain(`by ${authorLabel(PREVIEW_ENTRIES[0].author)}`);
  expect(on).toContain(">Use this pack<");
  expect(on).toContain(esc(MARKET_COPY.useNote));
  expect(html(<PackView {...base} canUse={false} />)).not.toContain("Use this pack");
});

test("pack page errors: title, remediation, Retry", () => {
  const out = html(<PackView error={{ code: "MARKET_PACK_NOT_FOUND", message: "no pack x", remediation: "Pick one from the list." }} onRetry={noop} />);
  expect(out).toContain("Couldn&#x27;t load this pack.");
  expect(out).toContain("Pick one from the list.");
  expect(out).toContain(">Retry<");
  expect(html(<PackView loading />).match(/data-skeleton/g)?.length).toBe(3);
});

test("query option builders call exactly one market_action each", async () => {
  const l = recorder({ registry: "r", packs: [] });
  await packQueryOptions(l.call).queryFn();
  expect(l.calls).toEqual([["market_action", { argv: ["pack", "list"] }]]);
  const p = recorder({ entry: {}, pack: {} });
  await packPageQueryOptions(p.call, "weekly-newsletter").queryFn();
  expect(p.calls).toEqual([["market_action", { argv: ["pack", "show", "weekly-newsletter"] }]]);
});

test("LiveMarketplace: the list route shows the skeleton and no Back; a pack route shows Back and no filter", () => {
  const r = recorder({});
  const list = wrap(<LiveMarketplace pack={null} call={r.call} canUse={false} onUse={noop} />);
  expect(list.match(/data-skeleton/g)?.length).toBe(3);
  expect(list).not.toContain("to Marketplace");
  const page = wrap(<LiveMarketplace pack="weekly-newsletter" call={r.call} canUse onUse={noop} />);
  expect(page).toContain("to Marketplace");
  expect(page).not.toContain("Filter packs");
  expect(r.calls).toEqual([]);
});

test("browser preview answers the marketplace and share verbs", async () => {
  const inv = previewInvoke("full");
  expect(((await inv("market_action", { argv: ["pack", "list"] })) as { packs: unknown[] }).packs.length).toBe(2);
  for (const e of PREVIEW_ENTRIES) {
    const r = (await inv("market_action", { argv: ["pack", "show", e.id] })) as { entry: PackEntry; pack: { id: string } };
    expect(r.pack.id).toBe(e.id);
  }
  expect(await inv("market_action", { argv: ["pack", "show", "nope-x"] }).catch((e: { code: string }) => e.code)).toBe("MARKET_PACK_NOT_FOUND");
  const ex = (await inv("run_action", { id: "efk-self", argv: ["pack", "export"] })) as { id: string; author?: unknown };
  expect(ex.id).toBe(PREVIEW_PACKS[0].id);
  expect(ex.author).toBeUndefined();
  const pub = (await inv("run_action", { id: "efk-self", argv: ["pack", "publish", "--stdin"], stdin: JSON.stringify({ id: "my-pack" }) })) as { pr_url: string; updated: boolean; key_file: string };
  expect(pub.pr_url).toBe("https://github.com/weblancaster/efk-packs/pull/7");
  expect(pub.updated).toBe(false);
  expect(pub.key_file).toBe("/home/you/.config/efk/pack-keys.json");
  const err = await previewInvoke("market-error")("market_action", { argv: ["pack", "list"] }).catch((e: { code: string; remediation: string }) => e);
  expect((err as { code: string }).code).toBe("MARKET_UNREACHABLE");
  // `?state=market-error` reaches the preview as "market" (previewStateFor stops at the dash).
  expect(await previewInvoke("market")("market_action", { argv: ["pack", "list"] }).catch((e: { code: string }) => e.code)).toBe("MARKET_UNREACHABLE");
});
