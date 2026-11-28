import { expect, mock, test } from "bun:test";
import type { Snapshot } from "./notify";
import { createAttention, type AttentionDeps } from "./attention";
import { EMPTY } from "./screens/overview.fixtures";

// Badge writes are fire and forget: whatever setBadgeCount does (an older shell without the permission rejects it, a
// missing window throws), the app shows no error and the controller keeps working. A rejection nobody handles fails
// the test it happens in (bun reports it), so every scenario ends with a macrotask turn that lets one surface.

/** One factory with `n` items in needs_you (server count n), so the badge total is n. */
const ny = (n: number): Snapshot => {
  const items = Array.from({ length: n }, (_, i) => ({ id: `t${i}`, kind: "task", title: `T ${i}`, status: "x", since: null }));
  const off_path = EMPTY.off_path.map((b) => (b.id === "needs_you" ? { ...b, items, task_count: n, count: n } : b));
  return new Map([["a", { name: "A", overview: { ...EMPTY, off_path } }]]);
};
const controller = (setBadge: AttentionDeps["setBadge"]) =>
  createAttention({ setBadge, chime: () => undefined, hasFocus: () => false, selected: () => null });
const settled = () => new Promise((r) => setTimeout(r, 0));

test("a rejected badge write is swallowed: nothing thrown or logged, one attempt per change, no retry loop", async () => {
  const logged: unknown[][] = [];
  const real = { error: console.error, warn: console.warn };
  console.error = (...a: unknown[]) => void logged.push(a);
  console.warn = (...a: unknown[]) => void logged.push(a);
  try {
    const setBadge = mock(async (_n?: number) => {
      throw new Error("window.set_badge_count not allowed");
    });
    const a = controller(setBadge);
    await a.push(ny(1), true);
    await a.push(ny(2), false);
    await a.push(ny(2), true);
    await a.dispose();
    await settled();
    expect(setBadge.mock.calls).toEqual([[1], [2], [undefined]]);
    expect(logged).toEqual([]);
  } finally {
    Object.assign(console, real);
  }
});

test("a rejected write in flight does not drop the newer total queued behind it", async () => {
  const waiting: { resolve(): void; reject(e: Error): void }[] = [];
  const setBadge = mock((_n?: number) => new Promise<void>((resolve, reject) => waiting.push({ resolve, reject })));
  const a = controller(setBadge);
  const pushes = [a.push(ny(2), true), a.push(ny(3), true), a.push(ny(1), true)];
  expect(setBadge.mock.calls).toEqual([[2]]);
  waiting.shift()!.reject(new Error("denied"));
  await settled();
  expect(setBadge.mock.calls).toEqual([[2], [1]]);
  waiting.shift()!.resolve();
  await Promise.all(pushes);
  await settled();
  expect(setBadge.mock.calls).toEqual([[2], [1]]);
});

test("a setBadge that throws before it returns a promise is swallowed, and later totals are still written", async () => {
  const setBadge = mock((_n?: number): Promise<void> => {
    throw new Error("no current window");
  });
  const a = controller(setBadge);
  await a.push(ny(1), true);
  expect(setBadge.mock.calls).toEqual([[1]]);
  setBadge.mockImplementation(async () => undefined);
  await a.push(ny(2), true);
  await a.dispose();
  await a.push(ny(3), true);
  await settled();
  expect(setBadge.mock.calls).toEqual([[1], [2], [undefined], [3]]);
});

test("dispose resolves when its clearing write is rejected, and the controller works after it", async () => {
  const setBadge = mock(async (_n?: number) => undefined);
  const a = controller(setBadge);
  await a.push(ny(2), true);
  setBadge.mockImplementation(async () => {
    throw new Error("denied");
  });
  await a.dispose();
  setBadge.mockImplementation(async () => undefined);
  await a.push(ny(3), true);
  await settled();
  expect(setBadge.mock.calls).toEqual([[2], [undefined], [3]]);
});
