import { expect, test } from "bun:test";
import { MARKET_ARGV, PACK_MAX_BYTES, authorLabel, packBody, packBytes, packPageQueryOptions, packQueryOptions, listPacks, showPack, validContact, validPackId, type Pack } from "./market";

const recorder = (reply: unknown) => {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const call = async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args]);
    return reply;
  };
  return { call, calls };
};

test("validPackId is the Go and Rust rule", () => {
  for (const ok of ["ab", "weekly-newsletter", "a".repeat(48), "a1", "1a"]) expect(validPackId(ok)).toBe(true);
  for (const bad of ["a", "Bad", "-ab", "ab-", "a_b", "a".repeat(49), "", "../a", "a b"]) expect(validPackId(bad)).toBe(false);
});

test("MARKET_ARGV is exactly the allowlisted argv", () => {
  expect(MARKET_ARGV.list()).toEqual(["pack", "list"]);
  expect(MARKET_ARGV.show("weekly-newsletter")).toEqual(["pack", "show", "weekly-newsletter"]);
  expect(MARKET_ARGV.install("weekly-newsletter")).toEqual(["pack", "install", "weekly-newsletter"]);
  expect(MARKET_ARGV.export()).toEqual(["pack", "export"]);
  expect(MARKET_ARGV.publish()).toEqual(["pack", "publish", "--stdin"]);
});

test("listPacks and showPack call only market_action", async () => {
  const entry = { id: "a1", name: "A", summary: "s", author: { kind: "github", value: "alice" } as const, workflows: 1, sha256: "x" };
  const l = recorder({ registry: "r", packs: [entry] });
  expect(await listPacks(l.call)).toEqual([entry]);
  expect(l.calls).toEqual([["market_action", { argv: ["pack", "list"] }]]);
  const s = recorder({ entry, pack: {} });
  await showPack(s.call, "a1");
  expect(s.calls).toEqual([["market_action", { argv: ["pack", "show", "a1"] }]]);
});

test("query options: the list runs pack list once, a pack page runs pack show once", async () => {
  const l = recorder({ registry: "r", packs: [] });
  const lo = packQueryOptions(l.call);
  expect(lo.queryKey).toEqual(["packs"]);
  expect(lo.retry).toBe(0);
  await lo.queryFn();
  expect(l.calls).toEqual([["market_action", { argv: ["pack", "list"] }]]);
  const p = recorder({ entry: {}, pack: {} });
  const po = packPageQueryOptions(p.call, "weekly-newsletter");
  expect(po.queryKey).toEqual(["pack", "weekly-newsletter"]);
  expect(po.retry).toBe(0);
  await po.queryFn();
  expect(p.calls).toEqual([["market_action", { argv: ["pack", "show", "weekly-newsletter"] }]]);
});

test("packBody trims the three edits and keeps everything else", () => {
  const draft: Pack = {
    schema: 2, id: "old", name: "Old", summary: "old", goals: ["g"], never_without_me: ["n"],
    workflows: [{ id: "w", name: "W", trigger: "t", steps: [{ do: "d", tool: "gh" }], done_when: "x", ships_to: "the email tool" }],
  };
  const author = { kind: "github", value: "alice" } as const;
  const out = JSON.parse(packBody(draft, { id: " new-id ", name: "  New  ", summary: " Sum\n", author })) as Pack;
  expect(out).toEqual({ ...draft, id: "new-id", name: "New", summary: "Sum", author });
  expect(packBody(draft, { id: "a1", name: "n", summary: "s", author }).endsWith("}\n")).toBe(true);
});

test("packBody sets the contact author, dropping a leading @", () => {
  const draft: Pack = { schema: 2, id: "old", name: "Old", summary: "old", goals: ["g"], workflows: [] };
  const out = JSON.parse(packBody(draft, { id: "a1", name: "n", summary: "s", author: { kind: "x", value: " @alice " } })) as Pack;
  expect(out.author).toEqual({ kind: "x", value: "alice" });
});

test("validContact is the Go, relay and registry rule", () => {
  for (const ok of [
    { kind: "github", value: "alice" }, { kind: "github", value: "@alice" }, { kind: "github", value: "a" },
    { kind: "x", value: "alice_b" }, { kind: "website", value: "https://alice.dev/p" }, { kind: "email", value: "a+b@ex.co" },
  ] as const) expect(validContact(ok)).toBe(true);
  for (const bad of [
    { kind: "github", value: "-a" }, { kind: "github", value: "alice-" }, { kind: "x", value: "waytoolonghandle_x" },
    { kind: "website", value: "http://a.dev" }, { kind: "email", value: "a@b" },
  ] as const) expect(validContact(bad)).toBe(false);
});

test("authorLabel names the contact kind", () => {
  expect(authorLabel({ kind: "github", value: "alice" })).toBe("@alice on GitHub");
  expect(authorLabel({ kind: "x", value: "alice" })).toBe("@alice on X");
  expect(authorLabel({ kind: "website", value: "https://alice.dev/packs" })).toBe("alice.dev");
  expect(authorLabel({ kind: "email", value: "alice@example.com" })).toBe("alice@example.com");
});

test("packBytes counts UTF-8 bytes, not characters", () => {
  expect(packBytes("é")).toBe(2);
  expect(packBytes("abc")).toBe(3);
  expect(PACK_MAX_BYTES).toBe(65536);
});
