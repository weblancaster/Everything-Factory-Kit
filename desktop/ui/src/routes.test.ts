import { describe, expect, test } from "bun:test";
import { boardHashFor, inboxHash, overviewHash, parseRoute, readLastFactory, resolveRoute, switchHash, writeLastFactory, LAST_FACTORY_KEY } from "./routes";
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

describe("board stages", () => {
  const stages = (h: string) => (parseRoute(h) as { stages: string[] }).stages;
  test("legacy single, multi list, unknown dropped, deduped, ordered, empty = all", () => {
    expect(stages("#board?stage=queued")).toEqual(["queued"]);
    expect(stages("#f/a/board?stage=queued,building")).toEqual(["queued", "building"]);
    expect(stages("#board?stage=nope,queued,bogus")).toEqual(["queued"]);
    expect(stages("#board?stage=released,queued,queued,planning")).toEqual(["planning", "queued", "released"]);
    expect(stages("#board")).toEqual([]);
    expect(stages("#board?stage=")).toEqual([]);
    expect(stages("#board?stage=nope")).toEqual([]);
  });
  test("round-trip and single-id callers", () => {
    expect(boardHashFor("a", "planning")).toBe("#f/a/board?stage=planning");
    expect(boardHashFor("a", ["building", "queued"])).toBe("#f/a/board?stage=queued,building");
    expect(boardHashFor("a", [])).toBe("#f/a/board");
    expect(stages(boardHashFor("a", ["verifying", "planning"]))).toEqual(["planning", "verifying"]);
  });
  test("switchHash preserves a multi-stage selection", () => {
    expect(switchHash({ kind: "board", id: "a", stages: ["queued", "building"] }, "b")).toBe("#f/b/board?stage=queued,building");
    expect(switchHash({ kind: "board", id: "a", stages: [] }, "b")).toBe("#f/b/inbox");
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
