import { expect, test } from "bun:test";
import { installedAgo, loadUiStatus, reloadUi, signalReady } from "./uiStatus";

test("signalReady calls ui_ready once in Tauri, never in a browser, and swallows errors", async () => {
  const calls: string[] = [];
  await signalReady(async (c) => void calls.push(c), true);
  await signalReady(async (c) => void calls.push(c), false);
  await signalReady(async () => { throw new Error("x"); }, true);
  expect(calls).toEqual(["ui_ready"]);
});

test("loadUiStatus calls ui_status", async () => {
  const calls: string[] = [];
  const st = await loadUiStatus(async (c) => { calls.push(c); return { shell_version: "0.1.0" }; });
  expect(calls).toEqual(["ui_status"]);
  expect(st.shell_version).toBe("0.1.0");
});

test("installedAgo", () => {
  const now = new Date("2026-11-19T12:00:00Z");
  expect(installedAgo(null, now)).toBe("never");
  expect(installedAgo("2026-11-19T11:59:30Z", now)).toBe("just now");
  expect(installedAgo("2026-11-19T11:50:00Z", now)).toBe("10 min ago");
  expect(installedAgo("2026-11-19T09:00:00Z", now)).toBe("3 h ago");
  expect(installedAgo("2026-11-17T12:00:00Z", now)).toBe("2 d ago");
});

test("Retry re-calls ui_status each time", async () => {
  let n = 0;
  const call = async () => { n++; if (n === 1) throw new Error("x"); return { shell_version: "0.1.0" }; };
  await loadUiStatus(call).catch(() => undefined);
  await loadUiStatus(call);
  expect(n).toBe(2);
});

test("reloadUi reloads only when installed", () => {
  let n = 0;
  expect(reloadUi({ source: "installed" }, () => { n++; })).toBe(true);
  expect(reloadUi({ source: "bundled" }, () => { n++; })).toBe(false);
  expect(n).toBe(1);
});
