import { expect, test } from "bun:test";
import { initialState, transition, isDaemonStale, type FactoryRow } from "./state";

function factory(overrides: Partial<FactoryRow> = {}): FactoryRow {
  return {
    id: "efk-1",
    name: "demo",
    root: "/tmp/demo",
    watch_port: 4747,
    running: true,
    missing: false,
    valid: true,
    ...overrides,
  };
}

test("AC-5: new index entry transitions to Factory found", () => {
  const now = Date.now();
  const state = initialState(now);
  const next = transition(state, now + 1000, [factory()], null, null);
  expect(next.flow).toBe("factory-found");
});

test("AC-5: running false transitions to Start daemon", () => {
  const now = Date.now();
  const first = transition(initialState(now), now + 1000, [factory()], null, null);
  const next = transition(first, now + 2000, [factory()], { running: false, last_tick_at: new Date(now).toISOString() }, null);
  expect(next.flow).toBe("start-daemon");
});

test("AC-5: stale heartbeat shows daemon-down banner", () => {
  const now = Date.now();
  const first = transition(initialState(now), now + 1000, [factory()], null, null);
  const lastTick = new Date(now - (95 * 1000)).toISOString();
  const next = transition(first, now, [factory()], { running: true, last_tick_at: lastTick, interval_sec: 30 }, null);
  expect(next.flow).toBe("dashboard");
  expect(next.daemonDownBanner).toBe(true);
});

test("AC-5: missing interval_sec falls back to 30", () => {
  const now = Date.now();
  const lastTick = new Date(now - (95 * 1000)).toISOString();
  expect(isDaemonStale(now, { running: true, last_tick_at: lastTick })).toBe(true);
});

test("AC-5: identity mismatch transitions to port-conflict", () => {
  const now = Date.now();
  const first = transition(initialState(now), now + 1000, [factory()], null, null);
  const second = transition(first, now + 2000, [factory()], { running: true, last_tick_at: new Date(now + 2000).toISOString(), interval_sec: 30 }, "/other/root");
  expect(second.flow).toBe("port-conflict");
});

test("AC-5: 30 minutes without a factory shows timeout help", () => {
  const now = Date.now();
  const next = transition(initialState(now), now + (30 * 60 * 1000), [], null, null);
  expect(next.flow).toBe("timeout");
});
