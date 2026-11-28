import { expect, test } from "bun:test";
import type { Overview, OverviewItem } from "./overview";
import type { Snapshot } from "./notify";
import { attentionTotal, enteredFactories, selectedFactory } from "./attention";
import { EMPTY } from "./screens/overview.fixtures";

const item = (id: string): OverviewItem => ({ id, kind: "task", title: `T ${id}`, status: "x", since: null });
/** One overview with the given item ids per bucket; count = visible items unless overridden. */
function ov(where: Record<string, string[]>, counts: Record<string, number> = {}): Overview {
  const fill = <T extends { id: string }>(bs: T[]) =>
    bs.map((b) => {
      const items = (where[b.id] ?? []).map(item);
      return { ...b, items, task_count: items.length, count: counts[b.id] ?? items.length };
    });
  return { ...EMPTY, stages: fill(EMPTY.stages), off_path: fill(EMPTY.off_path) };
}
const snap = (...fs: [string, Overview][]): Snapshot => new Map(fs.map(([id, o]) => [id, { name: id.toUpperCase(), overview: o }]));
const rows = [
  { id: "a", name: "A", valid: true, missing: false },
  { id: "b", name: "B", valid: true, missing: false },
];

test("attentionTotal sums the needs_you and blocked counts of every factory, nothing else", () => {
  const b = ov({ needs_you: ["t2"], blocked: ["t3"], retrying: ["t4"], queued: ["t5"] });
  expect(attentionTotal(snap(["a", ov({ needs_you: ["t1"] }, { needs_you: 4 })], ["b", b]))).toBe(6);
  expect(attentionTotal(snap(["a", ov({ queued: ["t1"], retrying: ["t2"] })]))).toBe(0);
  expect(attentionTotal(new Map())).toBe(0);
});

test("enteredFactories: first snapshot is silent", () => {
  expect(enteredFactories(undefined, snap(["a", ov({ needs_you: ["t1"] })]))).toEqual([]);
});

test("enteredFactories: a move into needs_you or blocked names the factory once", () => {
  const prev = snap(["a", ov({ building: ["t1", "t2"] })], ["b", ov({ queued: ["t9"] })]);
  expect(enteredFactories(prev, snap(["a", ov({ needs_you: ["t1"], blocked: ["t2"] })], ["b", ov({ queued: ["t9"] })]))).toEqual(["a"]);
});

test("enteredFactories: other moves, leaving, and needs_you -> blocked are silent", () => {
  const prev = snap(["a", ov({ needs_you: ["t1"], queued: ["t2"] })]);
  expect(enteredFactories(prev, snap(["a", ov({ blocked: ["t1"], building: ["t2"] })]))).toEqual([]);
  expect(enteredFactories(prev, snap(["a", ov({ released: ["t1", "t2"] })]))).toEqual([]);
});

test("enteredFactories: a hidden item raising the count still counts; a new factory does not", () => {
  const prev = snap(["a", ov({ needs_you: ["t1"] }, { needs_you: 5 })]);
  expect(enteredFactories(prev, snap(["a", ov({ needs_you: ["t1"] }, { needs_you: 6 })]))).toEqual(["a"]);
  expect(enteredFactories(prev, snap(["a", ov({ needs_you: ["t1"] }, { needs_you: 5 })], ["b", ov({ needs_you: ["t7"] })]))).toEqual([]);
});

test("selectedFactory follows the hash, then the last factory for legacy routes", () => {
  expect(selectedFactory("#f/b/board?stage=queued", rows, null)).toBe("b");
  expect(selectedFactory("#f/a/task/a.t1?from=board", rows, null)).toBe("a");
  expect(selectedFactory("#board", rows, "b")).toBe("b");
  expect(selectedFactory("#factories", rows, "a")).toBeNull();
  expect(selectedFactory("", rows, "a")).toBeNull();
  expect(selectedFactory("#f/zzz/inbox", rows, "a")).toBeNull();
  expect(selectedFactory("#gallery", rows, "a")).toBeNull();
});
