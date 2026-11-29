import { describe, expect, test } from "bun:test";
import { marketplaceHash, boardHashFor, detailHash, inboxHash, overviewHash, parseRoute, previewDetailHash, readLastFactory, resolveRoute, switchHash, writeLastFactory, LAST_FACTORY_KEY, NO_LIST, type DetailFrom, type DetailTarget } from "./routes";
import { previewStateFor } from "./App";
import { activityHash, healthHash } from "./routes";
import type { FactoryRow } from "./factories";

const row = (id: string, extra: Partial<FactoryRow> = {}): FactoryRow => ({ id, name: id, root: `/r/${id}`, valid: true, missing: false, ...extra });
const A = row("a"), B = row("b"), BAD = row("bad", { valid: false }), GONE = row("gone", { missing: true, valid: false });

describe("parseRoute", () => {
  test("new and legacy routes", () => {
    expect(parseRoute("#gallery")).toEqual({ kind: "gallery" });
    expect(parseRoute("#factories")).toEqual({ kind: "factories" });
    expect(parseRoute("#factories?state=empty")).toEqual({ kind: "factories" });
    expect(parseRoute("")).toEqual({ kind: "default" });
    expect(parseRoute("#")).toEqual({ kind: "default" });
    expect(parseRoute("#overview")).toEqual({ kind: "inbox", id: null });
    expect(parseRoute("#overview?state=empty")).toEqual({ kind: "inbox", id: null });
    expect(parseRoute("#board?stage=queued")).toEqual({ kind: "board", id: null, stages: ["queued"] });
    expect(parseRoute("#board?stage=released,queued,nope")).toEqual({ kind: "board", id: null, stages: ["queued", "released"] });
    expect(boardHashFor("a", ["queued", "building"])).toBe("#f/a/board?stage=queued,building");
    expect(boardHashFor("a", [])).toBe("#f/a/board");
    expect(parseRoute("#board?stage=nope")).toEqual({ kind: "board", id: null, stages: [] });
    expect(parseRoute("#f/a/overview")).toEqual({ kind: "inbox", id: "a" });
    expect(parseRoute("#f/a/board?stage=building")).toEqual({ kind: "board", id: "a", stages: ["building"] });
    expect(parseRoute("#f/%E0%A4%A/overview")).toEqual({ kind: "factories" });
  });
  test("unicode / reserved ids round-trip through the hash builders", () => {
    for (const id of ["日本語-factory", "a b?c&d/e", "émoji🚀"]) {
      expect(parseRoute(overviewHash(id))).toEqual({ kind: "inbox", id });
      expect(parseRoute(boardHashFor(id, "passed"))).toEqual({ kind: "board", id, stages: ["passed"] });
    }
  });
});

describe("resolveRoute", () => {
  test("default: 0 → factories, 1 usable → its overview, >1 → factories", () => {
    expect(resolveRoute({ kind: "default" }, [], null)).toEqual({ kind: "factories", notice: false });
    expect(resolveRoute({ kind: "default" }, [A, BAD, GONE], null)).toEqual({ kind: "inbox", id: "a" });
    expect(resolveRoute({ kind: "default" }, [A, B], "b")).toEqual({ kind: "factories", notice: false });
  });
  test("legacy routes use last-selected when usable, else first usable", () => {
    expect(resolveRoute({ kind: "inbox", id: null }, [A, B], "b")).toEqual({ kind: "inbox", id: "b" });
    expect(resolveRoute({ kind: "inbox", id: null }, [BAD, A, B], "bad")).toEqual({ kind: "inbox", id: "a" });
    expect(resolveRoute({ kind: "board", id: null, stages: ["queued"] }, [A, B], null)).toEqual({ kind: "board", id: "a", stages: ["queued"] });
    expect(resolveRoute({ kind: "inbox", id: null }, [BAD], null)).toEqual({ kind: "factories", notice: false });
  });
  test("unknown or unusable id redirects to factories with a notice", () => {
    expect(resolveRoute({ kind: "inbox", id: "zzz" }, [A], null)).toEqual({ kind: "factories", notice: true });
    expect(resolveRoute({ kind: "board", id: "bad", stages: [] }, [A, BAD], null)).toEqual({ kind: "factories", notice: true });
  });
  test("switching keeps the board stage", () => {
    expect(switchHash({ kind: "board", id: "a", stages: ["queued"] }, "b")).toBe("#f/b/board?stage=queued");
    expect(switchHash({ kind: "inbox", id: "a" }, "b")).toBe("#f/b/inbox");
  });
});

describe("last factory storage", () => {
  test("round-trips and tolerates missing/throwing storage", () => {
    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    writeLastFactory("x", store);
    expect(m.get(LAST_FACTORY_KEY)).toBe("x");
    expect(readLastFactory(store)).toBe("x");
    const boom = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(readLastFactory(boom)).toBeNull();
    expect(() => writeLastFactory("x", boom)).not.toThrow();
    expect(readLastFactory(null)).toBeNull();
  });
});

test("inbox route parses and builds", () => {
  expect(parseRoute("#f/efk/inbox")).toEqual({ kind: "inbox", id: "efk" });
  expect(parseRoute("#f/efk/inbox?state=clear")).toEqual({ kind: "inbox", id: "efk" });
  expect(parseRoute("#inbox?state=full")).toEqual({ kind: "inbox", id: null });
  expect(inboxHash("a b")).toBe("#f/a%20b/inbox");
});
test("default and legacy overview resolve to inbox", () => {
  const rows = [{ id: "x", name: "x", root: "/x", valid: true, missing: false, running: true }];
  expect(resolveRoute({ kind: "default" }, rows, null)).toEqual({ kind: "inbox", id: "x" });
  expect(resolveRoute(parseRoute("#f/x/overview") as { kind: "inbox"; id: string }, rows, null)).toEqual({ kind: "inbox", id: "x" });
  expect(resolveRoute({ kind: "inbox", id: "x" }, rows, null)).toEqual({ kind: "inbox", id: "x" });
});

test("activity and health routes (T12b, R7)", () => {
  expect(parseRoute("#f/x/activity")).toEqual({ kind: "activity", id: "x" });
  expect(parseRoute("#f/x/health")).toEqual({ kind: "health", id: "x" });
  expect(parseRoute("#activity?state=full")).toEqual({ kind: "activity", id: null });
  expect(parseRoute("#health")).toEqual({ kind: "health", id: null });
  const rows = [{ id: "x", name: "x", root: "/x", valid: true, missing: false, running: true }];
  expect(resolveRoute({ kind: "activity", id: "x" }, rows, null)).toEqual({ kind: "activity", id: "x" });
  expect(resolveRoute({ kind: "health", id: null }, rows, null)).toEqual({ kind: "health", id: "x" });
  expect(activityHash("a b")).toBe("#f/a%20b/activity");
  expect(healthHash("x")).toBe("#f/x/health");
});

describe("detail routes", () => {
  const D = (id: string | null, type: DetailTarget["type"], tid: string, from: DetailFrom = NO_LIST) => ({ kind: "detail" as const, id, target: { type, id: tid }, from });
  test("task, plan and decision pages parse with the list they were opened from", () => {
    expect(parseRoute("#f/a/task/self.t101?from=board&stage=queued,building")).toEqual(D("a", "task", "self.t101", { list: "board", stages: ["queued", "building"] }));
    expect(parseRoute("#f/a/task/self.t101?from=board")).toEqual(D("a", "task", "self.t101", { list: "board", stages: [] }));
    expect(parseRoute("#f/a/task/self.t101?from=plan&plan=self")).toEqual(D("a", "task", "self.t101", { list: "plan", planId: "self" }));
    expect(parseRoute("#f/a/plan/billing?from=inbox")).toEqual(D("a", "plan", "billing", { list: "inbox" }));
    expect(parseRoute("#f/a/decision/eff-9")).toEqual(D("a", "decision", "eff-9"));
    expect(parseRoute("#f/a/task/x?from=plan")).toEqual(D("a", "task", "x"));
    expect(parseRoute("#f/a/task/x?from=nope")).toEqual(D("a", "task", "x"));
    expect(parseRoute("#task/self.t101?from=board&stage=queued&state=taskbuilding")).toEqual(D(null, "task", "self.t101", { list: "board", stages: ["queued"] }));
    expect(parseRoute("#decision/eff-9?from=inbox&state=full")).toEqual(D(null, "decision", "eff-9", { list: "inbox" }));
    expect(parseRoute("#f/a/task/%E0%A4%A")).toEqual({ kind: "factories" });
    expect(parseRoute("#f/%E0%A4%A/task/x")).toEqual({ kind: "factories" });
    expect(previewStateFor("#task/self.t101?from=board&stage=queued&state=taskbuilding")).toBe("taskbuilding");
  });
  test("builders round-trip unicode and reserved ids", () => {
    for (const id of ["日本語-factory", "a b?c&d/e"]) {
      for (const t of ["self.t1", "x/y&z?", "plan:billing"]) {
        expect(parseRoute(detailHash(id, { type: "task", id: t }, { list: "plan", planId: "p&q" }))).toEqual(D(id, "task", t, { list: "plan", planId: "p&q" }));
        expect(parseRoute(detailHash(id, { type: "decision", id: t }, { list: "inbox" }))).toEqual(D(id, "decision", t, { list: "inbox" }));
      }
    }
    expect(detailHash("a", { type: "task", id: "self.t1" }, { list: "board", stages: [] })).toBe("#f/a/task/self.t1?from=board");
    expect(detailHash("a", { type: "task", id: "self.t1" }, { list: "board", stages: ["queued", "building"] })).toBe("#f/a/task/self.t1?from=board&stage=queued,building");
    expect(detailHash("a", { type: "plan", id: "billing" })).toBe("#f/a/plan/billing");
    expect(previewDetailHash({ type: "task", id: "self.t1" }, { list: "board", stages: ["queued"] }, "taskbuilding")).toBe("#task/self.t1?from=board&stage=queued&state=taskbuilding");
    expect(previewDetailHash({ type: "plan", id: "self" }, NO_LIST, "planrunning")).toBe("#plan/self?state=planrunning");
  });
  test("resolveRoute keeps target and list; unknown factory → notice; switching factory → its inbox", () => {
    const r = { kind: "detail" as const, id: null, target: { type: "plan" as const, id: "p" }, from: NO_LIST };
    expect(resolveRoute({ ...r, id: "a" }, [A, B], null)).toEqual({ ...r, id: "a" });
    expect(resolveRoute(r, [A, B], "b")).toEqual({ ...r, id: "b" });
    expect(resolveRoute({ ...r, id: "zzz" }, [A], null)).toEqual({ kind: "factories", notice: true });
    expect(switchHash({ ...r, id: "a" }, "b")).toBe("#f/b/inbox");
  });
});

describe("marketplace route", () => {
  test("list, pack page and a bad id (AC-13, AC-14)", () => {
    expect(parseRoute("#marketplace")).toEqual({ kind: "marketplace", pack: null });
    expect(parseRoute("#marketplace?state=market-error")).toEqual({ kind: "marketplace", pack: null });
    expect(parseRoute("#marketplace/weekly-newsletter")).toEqual({ kind: "marketplace", pack: "weekly-newsletter" });
    expect(parseRoute("#marketplace/weekly-newsletter?state=x")).toEqual({ kind: "marketplace", pack: "weekly-newsletter" });
    expect(parseRoute("#marketplace/Bad_ID")).toEqual({ kind: "marketplace", pack: null });
    expect(parseRoute("#marketplace/%E0%A4%A")).toEqual({ kind: "marketplace", pack: null });
    expect(parseRoute("#marketplace/a/b")).toEqual({ kind: "default" });
  });
  test("marketplaceHash round-trips", () => {
    expect(marketplaceHash()).toBe("#marketplace");
    expect(marketplaceHash("weekly-newsletter")).toBe("#marketplace/weekly-newsletter");
    expect(parseRoute(marketplaceHash("ab-1"))).toEqual({ kind: "marketplace", pack: "ab-1" });
  });
});
