import { expect, test } from "bun:test";
import { createController } from "./controller";
import { FakeRoot } from "./test-dom";

class FakeClock {
  nowMs = 0;
  jobs = new Map<number, () => void | Promise<void>>();
  nextId = 1;

  now(): number {
    return this.nowMs;
  }

  setInterval(fn: () => void, _ms: number): unknown {
    const id = this.nextId++;
    this.jobs.set(id, fn);
    return id;
  }

  clearInterval(id: unknown): void {
    this.jobs.delete(id as number);
  }

  async tick(ms: number): Promise<void> {
    this.nowMs += ms;
    for (const fn of this.jobs.values()) await fn();
  }
}

function makeApi() {
  return {
    calls: [] as string[],
    failApply: false,
    async install_self() {
      this.calls.push("install_self");
      return { path: "/tmp/efk", version: "1.0.0", sha256: "x", changed: true, on_path: true, quarantined: false };
    },
    async guide(harness: string) {
      this.calls.push(`guide:${harness}`);
      return "prompt";
    },
    async factories() {
      this.calls.push("factories");
      return {
        factories: [{ id: "f1", name: "Demo", root: "/tmp/demo", watch_port: 4747, running: false, missing: false, valid: true }],
        factories_path: "/tmp/f",
      };
    },
    async daemon_status(id: string) {
      this.calls.push(`daemon_status:${id}`);
      return { running: false, last_tick_at: new Date(Date.now()).toISOString(), interval_sec: 30 };
    },
    async daemon_install(id: string) {
      this.calls.push(`daemon_install:${id}`);
      return { ok: true };
    },
    async watch_start(id: string) {
      this.calls.push(`watch_start:${id}`);
      return { port: 4747 };
    },
    async watch_stop(id: string) {
      this.calls.push(`watch_stop:${id}`);
      return { ok: true };
    },
    async reassign_port(id: string) {
      this.calls.push(`reassign_port:${id}`);
      return { ok: true, id, watch_port: 4848 };
    },
    async update_check() {
      this.calls.push("update_check");
      return { current: { build_num: 1, sha: "a" }, available: { build_num: 42, sha: "b", published_at: "2025-01-01T00:00:00Z" } };
    },
    async update_apply() {
      this.calls.push("update_apply");
      if (this.failApply) throw { code: "COMMAND_FAILED", message: "boom" };
      return { applied_build: 42, restarted: [], deferred: ["f1"], warnings: [] };
    },
  };
}

test("AC-8: update_check on start and again at 30 min, and factories poll every 60s", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  const controller = createController(api as any, clock, root as unknown as HTMLElement, () => {});
  await controller.start();
  expect(api.calls.filter((x) => x === "update_check").length).toBe(1);

  await clock.tick(29 * 60 * 1000);
  expect(api.calls.filter((x) => x === "update_check").length).toBe(2);

  const before = api.calls.filter((x) => x === "factories").length;
  await clock.tick(60_000);
  expect(api.calls.filter((x) => x === "factories").length).toBeGreaterThan(before);
});

test("AC-8: Update now is single-flight, success restarts, failure shows retry", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  let restarted = 0;
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  const controller = createController(api as any, clock, root as unknown as HTMLElement, () => {
    restarted += 1;
  });
  await controller.start();

  await Promise.all([root.click("update-now"), root.click("update-now")]);
  expect(api.calls.filter((x) => x === "update_apply").length).toBe(1);
  expect(restarted).toBe(1);

  api.failApply = true;
  await root.click("update-now");
  expect(root.innerHTML).toContain("Update failed: boom");
  await root.click("update-now");
  expect(api.calls.filter((x) => x === "update_apply").length).toBe(3);
});
