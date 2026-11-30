import { expect, mock, test } from "bun:test";
import type { Overview, OverviewItem } from "./overview";
import { toNotification, type Snapshot } from "./notify";
import { buildSnapshot, createNotifier, notifierFor, tracksNotificationClicks, type NotifyDeps } from "./notifier";
import { EMPTY } from "./screens/overview.fixtures";

const item = (id: string): OverviewItem => ({ id, kind: "task", title: `T ${id}`, status: "x", since: null });
function ov(bucket: string): Overview {
  const fill = <T extends { id: string }>(bs: T[]) =>
    bs.map((b) => {
      const items = b.id === bucket ? [item("t1")] : [];
      return { ...b, items, task_count: items.length, count: items.length };
    });
  return { ...EMPTY, stages: fill(EMPTY.stages), off_path: fill(EMPTY.off_path) };
}
const snap = (bucket: string): Snapshot => new Map([["f", { name: "Fac", overview: ov(bucket) }]]);

function deps(over: Partial<NotifyDeps> = {}) {
  const unlisten = mock(() => undefined);
  let handler: (() => void) | undefined;
  const d = {
    isPermissionGranted: mock(async () => true),
    requestPermission: mock(async () => "granted" as const),
    send: mock((_n: { title: string; body: string }) => undefined),
    onAction: mock(async (h: () => void) => {
      handler = h;
      return unlisten;
    }),
    focusWindow: mock(async () => undefined),
    ...over,
  };
  return { d, unlisten, click: () => handler?.() };
}

test("first snapshot sends nothing", async () => {
  const { d } = deps();
  await createNotifier(d).push(snap("queued"));
  expect(d.send).not.toHaveBeenCalled();
  expect(d.requestPermission).not.toHaveBeenCalled();
});

test("one task moving buckets sends exactly once", async () => {
  const { d } = deps();
  const n = createNotifier(d);
  await n.push(snap("queued"));
  await n.push(snap("building"));
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledWith(toNotification({ kind: "task", factory: "Fac", taskId: "t1", title: "T t1", from: "Queued", to: "Building" }));
});

test("permission is requested once when not yet granted", async () => {
  const { d } = deps({ isPermissionGranted: mock(async () => false) });
  const n = createNotifier(d);
  await n.push(snap("queued"));
  await n.push(snap("building"));
  await n.push(snap("verifying"));
  expect(d.requestPermission).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledTimes(2);
});

test("permission denied: never sends, asks at most once", async () => {
  const { d } = deps({ isPermissionGranted: mock(async () => false), requestPermission: mock(async () => "denied" as const) });
  const n = createNotifier(d);
  await n.push(snap("queued"));
  await n.push(snap("building"));
  await n.push(snap("verifying"));
  expect(d.send).not.toHaveBeenCalled();
  expect(d.requestPermission).toHaveBeenCalledTimes(1);
});

test("click focuses the window once", async () => {
  const { d, click } = deps();
  await createNotifier(d).start();
  click();
  expect(d.focusWindow).toHaveBeenCalledTimes(1);
});

test("browser runtime: no Tauri deps built, nothing started or sent", async () => {
  const unhandled = mock(() => undefined);
  process.on("unhandledRejection", unhandled);
  const build = mock(() => deps().d);
  expect(notifierFor(false, build)).toBeNull();
  expect(build).not.toHaveBeenCalled();
  await new Promise((r) => setTimeout(r, 0));
  process.off("unhandledRejection", unhandled);
  expect(unhandled).not.toHaveBeenCalled();
  expect(notifierFor(true, build)).not.toBeNull();
});

test("lifecycle: start is idempotent, dispose unlistens once", async () => {
  const { d, unlisten } = deps();
  const n = createNotifier(d);
  await n.start();
  await n.start();
  expect(d.onAction).toHaveBeenCalledTimes(1);
  n.dispose();
  n.dispose();
  expect(unlisten).toHaveBeenCalledTimes(1);
});

test("dispose before start resolves still unlistens", async () => {
  const { d, unlisten } = deps();
  const n = createNotifier(d);
  const p = n.start();
  n.dispose();
  await p;
  expect(unlisten).toHaveBeenCalledTimes(1);
});

test("buildSnapshot omits unusable rows and rows without data", () => {
  const rows = [
    { id: "a", name: "A", valid: true, missing: false },
    { id: "b", name: "B", valid: true, missing: false },
    { id: "c", name: "C", valid: false, missing: false },
  ];
  const s = buildSnapshot(rows, [{ data: ov("queued") }, {}, { data: ov("queued") }]);
  expect([...s.keys()]).toEqual(["a"]);
});

const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const WIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const LINUX_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)";

test("AC-1: tracksNotificationClicks is off on macOS, on for Windows and Linux", () => {
  expect(tracksNotificationClicks(MAC_UA)).toBe(false);
  expect(tracksNotificationClicks(WIN_UA)).toBe(true);
  expect(tracksNotificationClicks(LINUX_UA)).toBe(true);
});

test("AC-2: without onAction, start and dispose are no-ops and notifications still send", async () => {
  const { d } = deps({ onAction: undefined });
  const n = createNotifier(d);
  await n.start();
  await n.start();
  n.dispose();
  await n.push(snap("queued"));
  await n.push(snap("building"));
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.focusWindow).not.toHaveBeenCalled();
});
