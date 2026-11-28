import { expect, mock, test } from "bun:test";
import type { Overview, OverviewItem } from "./overview";
import type { Snapshot } from "./notify";
import { attentionTotal, createAttention, enteredFactories, playChime, selectedFactory, type AttentionDeps, type ChimeAudio } from "./attention";
import { EMPTY } from "./screens/overview.fixtures";
import { readFileSync } from "node:fs";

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

function harness(env: { focused: boolean; selected: string | null } = { focused: false, selected: null }) {
  const d = {
    setBadge: mock(async (_n?: number) => undefined),
    chime: mock(() => undefined),
    hasFocus: () => env.focused,
    selected: () => env.selected,
  } satisfies AttentionDeps;
  return { d, env, a: createAttention(d) };
}
const ny = (n: number) => snap(["a", ov({ needs_you: Array.from({ length: n }, (_, i) => `t${i}`) })]);

test("badge: first push always writes, then only changes; 0 clears with undefined; dispose always clears", async () => {
  const { d, a } = harness();
  await a.push(ny(0), true);
  expect(d.setBadge.mock.calls).toEqual([[undefined]]);
  await a.push(ny(2), true);
  await a.push(ny(2), true);
  await a.push(ny(0), true);
  expect(d.setBadge.mock.calls).toEqual([[undefined], [2], [undefined]]);
  await a.dispose();
  expect(d.setBadge.mock.calls).toEqual([[undefined], [2], [undefined], [undefined]]);
  await a.push(ny(3), true);
  expect(d.setBadge.mock.calls).toEqual([[undefined], [2], [undefined], [undefined], [3]]);
});

test("badge: one write in flight at a time, latest count wins", async () => {
  const { d, a } = harness();
  const settle: (() => void)[] = [];
  d.setBadge.mockImplementation(() => new Promise<undefined>((r) => settle.push(() => r(undefined))));
  const pushes = [a.push(ny(2), true), a.push(ny(3), true), a.push(ny(1), true)];
  expect(d.setBadge.mock.calls).toEqual([[2]]);
  settle.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  expect(d.setBadge.mock.calls).toEqual([[2], [1]]);
  const disposed = a.dispose();
  settle.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  settle.shift()!();
  await Promise.all([...pushes, disposed]);
  expect(d.setBadge.mock.calls).toEqual([[2], [1], [undefined]]);
});

test("badge ignores the sound setting; a rejected setBadge is swallowed", async () => {
  const { d, a } = harness();
  d.setBadge.mockImplementation(async () => {
    throw new Error("not allowed");
  });
  await a.push(ny(1), false);
  expect(d.setBadge.mock.calls).toEqual([[1]]);
});

test("chime: once per push however many factories entered; silent for other moves", async () => {
  const { d, a } = harness();
  await a.push(snap(["a", ov({ queued: ["t1"] })], ["b", ov({ queued: ["t2"] })]), true);
  await a.push(snap(["a", ov({ building: ["t1"] })], ["b", ov({ queued: ["t2"] })]), true);
  expect(d.chime).not.toHaveBeenCalled();
  await a.push(snap(["a", ov({ needs_you: ["t1"] })], ["b", ov({ blocked: ["t2"] })]), true);
  expect(d.chime).toHaveBeenCalledTimes(1);
});

test("chime: silent only when the window is focused on the factory that changed", async () => {
  const before = snap(["a", ov({ queued: ["t1"] })]);
  const after = snap(["a", ov({ needs_you: ["t1"] })]);
  for (const [env, calls] of [
    [{ focused: true, selected: "a" }, 0],
    [{ focused: true, selected: "b" }, 1],
    [{ focused: true, selected: null }, 1],
    [{ focused: false, selected: "a" }, 1],
  ] as const) {
    const { d, a } = harness({ ...env });
    await a.push(before, true);
    await a.push(after, true);
    expect(d.chime).toHaveBeenCalledTimes(calls);
  }
});

test("sound off: no chime, and turning it back on does not replay what happened while off", async () => {
  const { d, a } = harness();
  await a.push(snap(["a", ov({ queued: ["t1", "t2"] })]), true);
  await a.push(snap(["a", ov({ needs_you: ["t1"], queued: ["t2"] })]), false);
  await a.push(snap(["a", ov({ needs_you: ["t1"], queued: ["t2"] })]), true);
  expect(d.chime).not.toHaveBeenCalled();
  await a.push(snap(["a", ov({ needs_you: ["t1", "t2"] })]), true);
  expect(d.chime).toHaveBeenCalledTimes(1);
});

test("sound back on: the first new item after un-muting chimes once", async () => {
  const { d, a } = harness();
  await a.push(snap(["a", ov({ queued: ["t1", "t2"] })]), true);
  await a.push(snap(["a", ov({ needs_you: ["t1"], queued: ["t2"] })]), false);
  await a.push(snap(["a", ov({ needs_you: ["t1", "t2"] })]), true);
  expect(d.chime).toHaveBeenCalledTimes(1);
});

/** Fake AudioContext: logs every scheduling call; `resume` moves it to `resumeTo` at currentTime 12. */
function fakeAudio(state: AudioContextState, resumeTo: AudioContextState) {
  const log: unknown[][] = [];
  const param = (name: string) => ({
    setValueAtTime: (v: number, t: number) => void log.push([name, "set", v, t]),
    exponentialRampToValueAtTime: (v: number, t: number) => void log.push([name, "ramp", v, t]),
  });
  const destination = { id: "dest" };
  const gain = { gain: param("gain"), connect: (n: unknown) => (log.push(["gain->", n]), n) };
  const osc = {
    type: "",
    frequency: param("freq"),
    connect: (n: unknown) => (log.push(["osc->", n === gain ? "gain" : n]), n),
    start: (t: number) => void log.push(["start", t]),
    stop: (t: number) => void log.push(["stop", t]),
  };
  const ctx = {
    state,
    currentTime: 10,
    destination,
    resume: mock(async () => {
      ctx.state = resumeTo;
      ctx.currentTime = 12;
    }),
    createOscillator: () => osc,
    createGain: () => gain,
  };
  return { log, osc, destination, ctx, audio: ctx as unknown as ChimeAudio };
}

test("playChime: one 880 Hz tone of 0.3 s into the destination on a running context", async () => {
  const f = fakeAudio("running", "running");
  expect(await playChime(f.audio)).toBe(true);
  expect(f.ctx.resume).not.toHaveBeenCalled();
  expect(f.osc.type).toBe("sine");
  expect(f.log).toEqual([
    ["freq", "set", 880, 10],
    ["gain", "set", 0.0001, 10],
    ["gain", "ramp", 0.2, 10.02],
    ["gain", "ramp", 0.0001, 10.3],
    ["osc->", "gain"],
    ["gain->", f.destination],
    ["start", 10],
    ["stop", 10.3],
  ]);
});

test("playChime: a suspended context is resumed first and scheduled once at the resumed time", async () => {
  const f = fakeAudio("suspended", "running");
  expect(await playChime(f.audio)).toBe(true);
  expect(f.ctx.resume).toHaveBeenCalledTimes(1);
  expect(f.log.filter((e) => e[0] === "start")).toEqual([["start", 12]]);
  expect(f.log).toHaveLength(8);
});

test("playChime: a context that stays suspended schedules nothing (the chime is dropped)", async () => {
  const f = fakeAudio("suspended", "suspended");
  expect(await playChime(f.audio)).toBe(false);
  expect(f.ctx.resume).toHaveBeenCalledTimes(1);
  expect(f.log).toEqual([]);
  f.ctx.resume.mockImplementation(async () => {
    throw new Error("no output device");
  });
  expect(await playChime(f.audio)).toBe(false);
  expect(f.log).toEqual([]);
});

/** A capability file, read from disk (not imported) so tsc's program stays inside desktop/ui. */
const capability = (name: string): { permissions: string[] } =>
  JSON.parse(readFileSync(new URL(`../../src-tauri/capabilities/${name}.json`, import.meta.url), "utf8"));

test("both capabilities allow setBadgeCount (embedded UI and installed UI bundle)", () => {
  expect(capability("main").permissions).toContain("core:window:allow-set-badge-count");
  expect(capability("ui-bundle").permissions).toContain("core:window:allow-set-badge-count");
});
