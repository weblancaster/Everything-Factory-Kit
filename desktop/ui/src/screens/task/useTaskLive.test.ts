import { expect, test } from "bun:test";
import { leftRunning, liveLoad, LIVE_MS, MOVING, pollEvery, refreshErrorOf, RUNNING } from "./useTaskLive";

test("pollEvery: 3 s, slowed so reads stay under a tenth of the time, at most 30 s", () => {
  expect(pollEvery(0)).toBe(LIVE_MS);
  expect(pollEvery(120)).toBe(LIVE_MS);
  expect(pollEvery(800)).toBe(8000);
  expect(pollEvery(60_000)).toBe(30_000);
});

test("liveLoad keeps the last good data through a failed refresh; refreshErrorOf says it failed", () => {
  const err = new Error("sidecar busy");
  expect(liveLoad({ error: err, data: { a: 1 } })).toEqual({ status: "ready", data: { a: 1 } });
  expect(refreshErrorOf({ error: err, data: { a: 1 } })?.message).toContain("sidecar busy");
  expect(liveLoad({ error: err }).status).toBe("error");
  expect(refreshErrorOf({ error: err })).toBeNull();
  expect(liveLoad({ error: null })).toEqual({ status: "loading" });
});

test("a passed task is still polled (autonomous release); only a run in progress polls its log", () => {
  expect([...MOVING].sort()).toEqual(["claimed", "queued", "submitted", "verified_fail", "verified_pass"]);
  expect([...RUNNING].sort()).toEqual(["claimed", "submitted"]);
});

test("a run that stops running gets one last log read (its receipt and final log)", () => {
  expect(leftRunning("submitted", "verified_fail")).toBe(true);
  expect(leftRunning("submitted", "verified_pass")).toBe(true);
  expect(leftRunning("claimed", "blocked")).toBe(true);
  expect(leftRunning("claimed", "submitted")).toBe(false);
  expect(leftRunning("queued", "claimed")).toBe(false);
  expect(leftRunning("", "verified_pass")).toBe(false);
});
