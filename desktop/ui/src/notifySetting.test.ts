import { expect, mock, test } from "bun:test";
import { createNotifySettingStore, NOTIFY_KEY, readNotifyEnabled, writeNotifyEnabled } from "./notifySetting";
import { createNotifier, pushIfEnabled, type NotifyDeps } from "./notifier";
import type { Snapshot } from "./notify";
import type { Overview, OverviewItem } from "./overview";
import { EMPTY } from "./screens/overview.fixtures";

const mem = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

test("default on; invalid value reads on; round trip", () => {
  expect(readNotifyEnabled(mem())).toBe(true);
  expect(readNotifyEnabled(mem({ [NOTIFY_KEY]: "banana" }))).toBe(true);
  const s = mem();
  writeNotifyEnabled(false, s);
  expect(readNotifyEnabled(s)).toBe(false);
  writeNotifyEnabled(true, s);
  expect(readNotifyEnabled(s)).toBe(true);
});

test("two subscribers observe one set(false) synchronously", () => {
  const store = createNotifySettingStore(mem());
  const a = mock(() => undefined);
  const b = mock(() => undefined);
  const ua = store.subscribe(a);
  store.subscribe(b);
  store.set(false);
  expect(a).toHaveBeenCalledTimes(1);
  expect(b).toHaveBeenCalledTimes(1);
  expect(store.get()).toBe(false);
  ua();
});

const item: OverviewItem = { id: "t1", kind: "task", title: "T", status: "x", since: null };
const ov = (bucket: string): Overview => {
  const fill = <T extends { id: string }>(bs: T[]) => bs.map((b) => { const items = b.id === bucket ? [item] : []; return { ...b, items, task_count: items.length, count: items.length }; });
  return { ...EMPTY, stages: fill(EMPTY.stages), off_path: fill(EMPTY.off_path) };
};
const snap = (b: string): Snapshot => new Map([["f", { name: "F", overview: ov(b) }]]);

function harness(granted = false) {
  const d: NotifyDeps = {
    isPermissionGranted: mock(async () => granted),
    requestPermission: mock(async () => "granted" as const),
    send: mock(() => undefined),
    onAction: mock(async () => () => undefined),
    focusWindow: mock(async () => undefined),
  };
  const n = createNotifier(d);
  const store = createNotifySettingStore(mem());
  const push = (s: Snapshot) => pushIfEnabled(n, store.get(), s);
  return { d, store, push };
}

test("off: changes send nothing and never request permission", async () => {
  const { d, store, push } = harness();
  store.set(false);
  await push(snap("queued"));
  await push(snap("building"));
  expect(d.send).not.toHaveBeenCalled();
  expect(d.requestPermission).not.toHaveBeenCalled();
});

test("off -> on: only the change after the first re-enabled snapshot sends", async () => {
  const { d, store, push } = harness(true);
  await push(snap("queued"));
  store.set(false);
  await push(snap("building"));
  await push(snap("verifying"));
  store.set(true);
  await push(snap("passed"));
  expect(d.send).not.toHaveBeenCalled();
  await push(snap("released"));
  expect(d.send).toHaveBeenCalledTimes(1);
});
