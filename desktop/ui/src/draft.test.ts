import { expect, test } from "bun:test";
import { EMPTY_DRAFT, NEW_REQUEST_DRAFT_KEY, clearDraft, hasDraft, readDraft, writeDraft } from "./draft";

const mem = () => {
  const m = new Map<string, string>();
  return { m, store: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } };
};
const boom = () => { throw new Error("denied"); };
const throwing = { getItem: boom, setItem: boom, removeItem: boom };
const D = { text: "build a page", planId: "p1" };

test("key is per factory", () => expect(NEW_REQUEST_DRAFT_KEY("f1")).toBe("efk.desktop.newRequestDraft.f1"));

test("round-trip stores {v:1,...}", () => {
  const { m, store } = mem();
  writeDraft("f", D, store);
  expect(JSON.parse(m.get(NEW_REQUEST_DRAFT_KEY("f"))!)).toEqual({ v: 1, ...D });
  expect(readDraft("f", store)).toEqual(D);
  expect(hasDraft("f", store)).toBe(true);
});

test("empty draft removes the key; clearDraft removes it", () => {
  const { m, store } = mem();
  writeDraft("f", D, store);
  writeDraft("f", { text: "  ", planId: " " }, store);
  expect(m.size).toBe(0);
  writeDraft("f", { text: "", planId: "p" }, store);
  expect(m.size).toBe(1);
  clearDraft("f", store);
  expect(m.size).toBe(0);
  expect(readDraft("f", store)).toEqual(EMPTY_DRAFT);
  expect(hasDraft("f", store)).toBe(false);
});

test("whitespace-only text is not a draft for hasDraft", () => {
  const { store } = mem();
  writeDraft("f", { text: "  ", planId: "x" }, store);
  expect(hasDraft("f", store)).toBe(false);
});

test("invalid JSON, wrong v and wrong field types read as empty", () => {
  const { m, store } = mem();
  const k = NEW_REQUEST_DRAFT_KEY("f");
  for (const raw of ["{nope", "null", "7", JSON.stringify({ v: 2, ...D }), JSON.stringify(D), JSON.stringify({ v: 1, text: 1, planId: "" }), JSON.stringify({ v: 1, text: "a", planId: null })]) {
    m.set(k, raw);
    expect(readDraft("f", store)).toEqual(EMPTY_DRAFT);
  }
});

test("throwing or missing store never throws and reads empty", () => {
  expect(() => writeDraft("f", D, throwing)).not.toThrow();
  expect(() => clearDraft("f", throwing)).not.toThrow();
  expect(readDraft("f", throwing)).toEqual(EMPTY_DRAFT);
  expect(hasDraft("f", throwing)).toBe(false);
  expect(() => writeDraft("f", D, null)).not.toThrow();
  expect(readDraft("f", null)).toEqual(EMPTY_DRAFT);
});

test("a failed write leaves the earlier stored draft intact", () => {
  const { store } = mem();
  writeDraft("f", D, store);
  const failing = { ...store, setItem: boom };
  expect(() => writeDraft("f", { ...D, text: "changed" }, failing)).not.toThrow();
  expect(readDraft("f", store)).toEqual(D);
});

test("per-factory isolation", () => {
  const { store } = mem();
  writeDraft("a", D, store);
  expect(readDraft("b", store)).toEqual(EMPTY_DRAFT);
  writeDraft("b", { ...D, text: "other" }, store);
  clearDraft("a", store);
  expect(readDraft("a", store)).toEqual(EMPTY_DRAFT);
  expect(readDraft("b", store).text).toBe("other");
});

test("unicode and 64 KB text round-trip byte-exact", () => {
  const { store } = mem();
  const uni = "héllo 世界 🚀 \u0000 line\r\nnext \"q\" \\ \u2028";
  writeDraft("f", { text: uni, planId: "ïd" }, store);
  expect(readDraft("f", store)).toEqual({ text: uni, planId: "ïd" });
  const big = "é🚀x".repeat(Math.ceil(65536 / 7)).slice(0, 65536);
  writeDraft("f", { text: big, planId: "" }, store);
  expect(readDraft("f", store).text).toBe(big);
  expect(new TextEncoder().encode(readDraft("f", store).text)).toEqual(new TextEncoder().encode(big));
});

test("an older draft's autonomous flag is ignored and never written back", () => {
  const { m, store } = mem();
  m.set(NEW_REQUEST_DRAFT_KEY("f"), JSON.stringify({ v: 1, text: "a", planId: "p", autonomous: true }));
  expect(readDraft("f", store)).toEqual({ text: "a", planId: "p" });
  writeDraft("f", readDraft("f", store), store);
  expect(JSON.parse(m.get(NEW_REQUEST_DRAFT_KEY("f"))!)).toEqual({ v: 1, text: "a", planId: "p" });
});
