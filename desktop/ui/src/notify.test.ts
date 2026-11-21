import { expect, test } from "bun:test";
import type { Overview, OverviewItem } from "./overview";
import { diffSnapshots, toNotification, type Snapshot } from "./notify";
import { EMPTY } from "./screens/overview.fixtures";

type Spec = Record<string, { items?: OverviewItem[]; task_count?: number; count?: number }>;
const it = (id: string, kind = "task", title = `T ${id}`): OverviewItem => ({ id, kind, title, status: "x", since: null });
const tk = (...ids: string[]) => ids.map((i) => it(i));

function ov(spec: Spec): Overview {
  const fill = <T extends { id: string }>(bs: T[]) =>
    bs.map((b) => {
      const s = spec[b.id];
      const items = s?.items ?? [];
      const tc = s?.task_count ?? items.filter((i) => i.kind === "task").length;
      return { ...b, items, task_count: tc, count: s?.count ?? items.length };
    });
  return { ...EMPTY, stages: fill(EMPTY.stages), off_path: fill(EMPTY.off_path) };
}
const snap = (...f: [string, string, Overview][]): Snapshot => new Map(f.map(([id, name, overview]) => [id, { name, overview }]));

test("first snapshot is a no-op", () => {
  expect(diffSnapshots(undefined, snap(["a", "A", ov({ queued: { items: tk("t1") } })]))).toEqual([]);
});

test("single change", () => {
  const p = snap(["a", "A", ov({ queued: { items: tk("t1") } })]);
  const n = snap(["a", "A", ov({ building: { items: tk("t1") } })]);
  const r = diffSnapshots(p, n);
  expect(r).toEqual([{ kind: "task", factory: "A", taskId: "t1", title: "T t1", from: "Queued", to: "Building" }]);
  expect(toNotification(r[0]!)).toEqual({ title: "T t1", body: "Queued → Building" });
});

test("new task without truncation, and removed task, produce nothing", () => {
  const p = snap(["a", "A", ov({ queued: { items: tk("t1") } })]);
  expect(diffSnapshots(p, snap(["a", "A", ov({ queued: { items: tk("t1", "t2") } })]))).toEqual([]);
  expect(diffSnapshots(p, snap(["a", "A", ov({})]))).toEqual([]);
});

const move4 = (name: string) => [
  snap(["a", name, ov({ queued: { items: tk("1", "2", "3", "4") } })]),
  snap(["a", name, ov({ building: { items: tk("1", "2", "3", "4") } })]),
] as const;

test("4 changes coalesce into one summary", () => {
  const [p, n] = move4("A");
  const r = diffSnapshots(p, n);
  expect(r).toEqual([{ kind: "summary", factory: "A", count: 4 }]);
  expect(toNotification(r[0]!)).toEqual({ title: "A", body: "4 tasks changed state" });
});

test("exactly 3 changes are not coalesced", () => {
  const p = snap(["a", "A", ov({ queued: { items: tk("1", "2", "3") } })]);
  const n = snap(["a", "A", ov({ building: { items: tk("1", "2", "3") } })]);
  expect(diffSnapshots(p, n).map((t) => t.kind)).toEqual(["task", "task", "task"]);
});

test("coalescing is per factory; output sorted by factory name", () => {
  const p = snap(["z", "Zed", ov({ queued: { items: tk("z1") } })], ["a", "Alpha", ov({ queued: { items: tk("1", "2", "3", "4") } })]);
  const n = snap(["z", "Zed", ov({ building: { items: tk("z1") } })], ["a", "Alpha", ov({ building: { items: tk("1", "2", "3", "4") } })]);
  const r = diffSnapshots(p, n);
  expect(r.map((t) => [t.kind, t.factory])).toEqual([["summary", "Alpha"], ["task", "Zed"]]);
});

test("newly seen factory produces nothing", () => {
  const p = snap(["a", "A", ov({})]);
  const n = snap(["a", "A", ov({})], ["b", "B", ov({ building: { items: tk("x") } })]);
  expect(diffSnapshots(p, n)).toEqual([]);
});

test("errored factory (missing overview) is skipped", () => {
  const p = snap(["a", "A", ov({ queued: { items: tk("t1") } })]);
  const n: Snapshot = new Map([["a", { name: "A", overview: undefined as unknown as Overview }]]);
  expect(diffSnapshots(p, n)).toEqual([]);
});

test("truncated prev bucket + newly seen task -> from empty", () => {
  const p = snap(["a", "A", ov({ queued: { items: tk("t1"), task_count: 5 } })]);
  const n = snap(["a", "A", ov({ queued: { items: tk("t1"), task_count: 5 }, building: { items: tk("t9") } })]);
  const r = diffSnapshots(p, n);
  expect(r).toEqual([{ kind: "task", factory: "A", taskId: "t9", title: "T t9", from: "", to: "Building" }]);
  expect(toNotification(r[0]!).body).toBe("→ Building");
});

test("task leaving visible items into a truncated next bucket -> nothing", () => {
  const p = snap(["a", "A", ov({ queued: { items: tk("t1") } })]);
  const n = snap(["a", "A", ov({ building: { items: tk("x"), task_count: 9 } })]);
  expect(diffSnapshots(p, n).filter((t) => t.kind === "task" && t.taskId === "t1")).toEqual([]);
});

const many = (n: number, kind: string, pre: string) => Array.from({ length: n }, (_, i) => it(`${pre}${i}`, kind));

test("mixed truncated bucket (400 tasks + 100 other, task_count 450) detects hidden tasks", () => {
  const items = [...many(400, "task", "t"), ...many(100, "effect", "e")];
  const p = snap(["a", "A", ov({ needs_you: { items, task_count: 450, count: 500 } })]);
  const n = snap(["a", "A", ov({ needs_you: { items, task_count: 450, count: 500 }, building: { items: tk("new") } })]);
  expect(diffSnapshots(p, n)).toEqual([{ kind: "task", factory: "A", taskId: "new", title: "T new", from: "", to: "Building" }]);
});

test("mixed full-but-untruncated bucket: new task produces nothing", () => {
  const items = [...many(400, "task", "t"), ...many(100, "effect", "e")];
  const b = { items, task_count: 400, count: 500 };
  const p = snap(["a", "A", ov({ needs_you: b })]);
  const n = snap(["a", "A", ov({ needs_you: b, building: { items: tk("new") } })]);
  expect(diffSnapshots(p, n)).toEqual([]);
});

test("non-task items never produce transitions", () => {
  const p = snap(["a", "A", ov({ queued: { items: [it("p1", "plan"), it("r1", "release"), it("e1", "effect")] } })]);
  const n = snap(["a", "A", ov({ building: { items: [it("p1", "plan"), it("r1", "release"), it("e1", "effect")] } })]);
  expect(diffSnapshots(p, n)).toEqual([]);
});
