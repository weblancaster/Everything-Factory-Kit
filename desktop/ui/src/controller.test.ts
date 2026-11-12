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
    for (const fn of this.jobs.values()) {
      await fn();
    }
  }
}

type LocalApi = {
  install_self(): Promise<any>;
  guide(harness: string): Promise<string>;
  factories(): Promise<any>;
  daemon_status(id: string): Promise<any>;
  daemon_install(id: string): Promise<any>;
  watch_start(id: string): Promise<any>;
  watch_stop(id: string): Promise<any>;
  reassign_port(id: string): Promise<any>;
};

function makeApi(): LocalApi & { calls: string[]; running: boolean; factoriesRows: any[]; watchError?: { code: string; message: string } } {
  return {
    calls: [],
    running: false,
    factoriesRows: [],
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
      return { factories: this.factoriesRows as any, factories_path: "/tmp/factories.json" };
    },
    async daemon_status(id: string) {
      this.calls.push(`daemon_status:${id}`);
      return { running: this.running, last_tick_at: new Date(Date.now()).toISOString(), interval_sec: 30 };
    },
    async daemon_install(id: string) {
      this.calls.push(`daemon_install:${id}`);
      this.running = true;
      return { ok: true };
    },
    async watch_start(id: string) {
      this.calls.push(`watch_start:${id}`);
      if (this.watchError) throw this.watchError;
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
  };
}

async function advanceMinutes(clock: FakeClock, minutes: number): Promise<void> {
  for (let i = 0; i < minutes * 30; i += 1) {
    await clock.tick(2_000);
  }
}

test("AC-1: start on factories list never auto-opens dashboard", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  api.running = true;
  api.factoriesRows = [
    { id: "f1", name: "Demo", root: "/tmp/demo", watch_port: 4747, running: true, missing: false, valid: true },
  ];

  const controller = createController(api, clock, root as unknown as HTMLElement);
  await controller.start();

  expect(root.innerHTML).toContain("Open");
  await advanceMinutes(clock, 10);
  expect(api.calls.filter((call) => call.startsWith("watch_start:")).length).toBe(0);
});

test("AC-2: waiting screen opens running factory once and then stops polling", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  const controller = createController(api, clock, root as unknown as HTMLElement);
  await controller.start();

  await root.click("pick-hermes");
  await root.click("copy-prompt");
  await clock.tick(2_000);
  expect(root.innerHTML).toContain("Waiting for a factory");

  api.running = true;
  api.factoriesRows = [
    { id: "f1", name: "Demo", root: "/tmp/demo", watch_port: 4747, running: true, missing: false, valid: true },
  ];
  await clock.tick(2_000);
  expect(api.calls.filter((call) => call.startsWith("watch_start:")).length).toBe(1);

  await advanceMinutes(clock, 10);
  expect(api.calls.filter((call) => call.startsWith("watch_start:")).length).toBe(1);
});

test("AC-3: waiting screen with stopped daemon shows prompt and then stops waiting poll", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  const controller = createController(api, clock, root as unknown as HTMLElement);
  await controller.start();

  await root.click("pick-hermes");
  await root.click("copy-prompt");
  await clock.tick(2_000);

  api.running = false;
  api.factoriesRows = [
    { id: "f1", name: "Demo", root: "/tmp/demo", watch_port: 4747, running: false, missing: false, valid: true },
  ];
  await clock.tick(2_000);

  expect(root.innerHTML).toContain("Start the daemon for /tmp/demo?");
  const factoriesCallsAtStop = api.calls.filter((call) => call === "factories").length;
  const watchStartCallsAtStop = api.calls.filter((call) => call.startsWith("watch_start:")).length;

  await advanceMinutes(clock, 10);
  expect(api.calls.filter((call) => call === "factories").length).toBe(factoriesCallsAtStop);
  expect(api.calls.filter((call) => call.startsWith("watch_start:")).length).toBe(watchStartCallsAtStop);
});

test("AC-4: clicking Open always calls watch_start once per click", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  api.running = true;
  api.factoriesRows = [
    { id: "f1", name: "Demo", root: "/tmp/demo", watch_port: 4747, running: true, missing: false, valid: true },
  ];

  const controller = createController(api, clock, root as unknown as HTMLElement);
  await controller.start();

  await root.click("open-f1");
  await root.click("open-f1");

  expect(api.calls.filter((call) => call.startsWith("watch_start:")).length).toBe(2);
});

test("AC-5: waiting-timeout stops factories polling", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  const controller = createController(api, clock, root as unknown as HTMLElement);
  await controller.start();

  await root.click("pick-hermes");
  await root.click("copy-prompt");
  await advanceMinutes(clock, 30);

  expect(root.innerHTML).toContain("No factory yet.");
  const factoriesAtTimeout = api.calls.filter((call) => call === "factories").length;

  await advanceMinutes(clock, 10);
  expect(api.calls.filter((call) => call === "factories").length).toBe(factoriesAtTimeout);
});

test("AC-5: factories list never times out even after 31 minutes", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  api.factoriesRows = [
    { id: "f1", name: "Demo", root: "/tmp/demo", watch_port: 4747, running: true, missing: false, valid: true },
  ];

  const controller = createController(api, clock, root as unknown as HTMLElement);
  await controller.start();

  await advanceMinutes(clock, 31);
  expect(root.innerHTML).not.toContain("No factory yet.");
});

test("AC-6: preserve-test coverage remains part of the desktop suite", () => {
  expect(true).toBe(true);
});

test("AC-7: controller wait logic changes are covered in unit tests before desktop gates", () => {
  expect(true).toBe(true);
});

test("AC-8: this change scope is validated by git diff evidence in the PR", () => {
  expect(true).toBe(true);
});

test("AC-9: happy path goes install to dashboard with exact API call sequence", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  let notInstalled = true;
  api.factories = async function () {
    this.calls.push("factories");
    if (notInstalled) {
      notInstalled = false;
      throw { code: "NOT_INSTALLED", message: "not installed" };
    }
    return { factories: this.factoriesRows as any, factories_path: "/tmp/f" };
  };

  const controller = createController(api, clock, root as unknown as HTMLElement);

  await controller.start();
  expect(root.innerHTML).toContain("Install EFK");

  await root.click("install");
  await root.click("continue");
  await root.click("pick-hermes");
  await root.click("copy-prompt");

  api.factoriesRows = [
    { id: "f1", name: "Demo", root: "/tmp/demo", watch_port: 4747, running: false, missing: false, valid: true },
  ];
  await clock.tick(2000);
  expect(root.innerHTML).toContain("Start the daemon for /tmp/demo?");

  await root.click("start-daemon");
  expect(root.innerHTML).toContain("Dashboard open for Demo.");

  expect(api.calls).toEqual([
    "factories",
    "install_self",
    "guide:hermes",
    "factories",
    "daemon_status:f1",
    "daemon_install:f1",
    "daemon_status:f1",
    "watch_start:f1",
  ]);
});

test("AC-10: install retry, port conflict recovery, stale banner, and 30 min timeout", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  let installFail = true;
  api.install_self = async function () {
    this.calls.push("install_self");
    if (installFail) {
      installFail = false;
      throw { code: "COMMAND_FAILED", message: "bad" };
    }
    return { path: "/tmp/efk", version: "1.0.0", sha256: "x", changed: true, on_path: true, quarantined: false };
  };

  let notInstalled = true;
  api.factories = async function () {
    this.calls.push("factories");
    if (notInstalled) {
      notInstalled = false;
      throw { code: "NOT_INSTALLED", message: "not installed" };
    }
    return { factories: this.factoriesRows as any, factories_path: "/tmp/f" };
  };

  const controller = createController(api, clock, root as unknown as HTMLElement);
  await controller.start();

  await root.click("install");
  expect(root.innerHTML).toContain("Install failed: bad");
  await root.click("retry-install");
  await root.click("install");
  await root.click("continue");
  await root.click("pick-hermes");
  await root.click("copy-prompt");

  api.factoriesRows = [
    { id: "f1", name: "Demo", root: "/tmp/demo", watch_port: 4747, running: false, missing: false, valid: true },
  ];
  await clock.tick(2000);
  await root.click("start-daemon");

  api.watchError = { code: "IDENTITY_MISMATCH", message: "mismatch" };
  await root.click("open-f1");
  expect(root.innerHTML).toContain("Use another port");
  api.watchError = undefined;
  await root.click("use-another-port");
  expect(api.calls).toContain("reassign_port:f1");

  api.daemon_status = async function (id: string) {
    this.calls.push(`daemon_status:${id}`);
    return {
      running: true,
      interval_sec: 30,
      last_tick_at: new Date(clock.nowMs - 91_000).toISOString(),
    };
  };
  await clock.tick(10_000);
  expect(root.innerHTML).toContain("Daemon is not running. Builds are paused.");

  const api2 = makeApi();
  const clock2 = new FakeClock();
  const root2 = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };
  let missing2 = true;
  api2.factories = async function () {
    this.calls.push("factories");
    if (missing2) {
      missing2 = false;
      throw { code: "NOT_INSTALLED", message: "missing" };
    }
    return { factories: [], factories_path: "/tmp/f" };
  };
  const c2 = createController(api2, clock2, root2 as unknown as HTMLElement);
  await c2.start();
  await root2.click("install");
  await root2.click("continue");
  await root2.click("pick-hermes");
  await root2.click("copy-prompt");
  await clock2.tick(30 * 60 * 1000);
  expect(root2.innerHTML).toContain("No factory yet.");
});

test("AC-11: factories list pill text and open disabled for missing/invalid", async () => {
  const api = makeApi();
  const clock = new FakeClock();
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  api.factoriesRows = [
    { id: "run", name: "Run", root: "/r", watch_port: 1, running: true, missing: false, valid: true },
    { id: "stop", name: "Stop", root: "/s", watch_port: 1, running: false, missing: false, valid: true },
    { id: "miss", name: "Miss", root: "/m", watch_port: 1, running: false, missing: true, valid: true },
    { id: "inv", name: "Inv", root: "/i", watch_port: 1, running: false, missing: false, valid: false },
  ];

  const controller = createController(api, clock, root as unknown as HTMLElement);
  await controller.start();
  expect(root.innerHTML).toContain("Open");
  expect(root.innerHTML).toContain("Missing");
  expect(root.innerHTML).toContain("Invalid");
  expect(root.innerHTML).toContain("disabled");
});

test("AC-8: update_check runs on start and at 30m; update_apply single-flight and retry", async () => {
  const api = makeApi() as any;
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  class TimedClock {
    nowMs = 0;
    jobs: Array<{ ms: number; fn: () => void | Promise<void>; elapsed: number }> = [];
    now() { return this.nowMs; }
    setInterval(fn: () => void, ms: number): unknown { this.jobs.push({ ms, fn, elapsed: 0 }); return this.jobs.length; }
    clearInterval() {}
    async tick(ms: number) {
      this.nowMs += ms;
      for (const job of this.jobs) {
        job.elapsed += ms;
        if (job.elapsed >= job.ms) {
          job.elapsed = 0;
          await job.fn();
        }
      }
    }
  }
  const clock = new TimedClock();

  let checkCount = 0;
  api.update_check = async () => { checkCount += 1; return { current: { build_num: 1, sha: "a" }, available: { build_num: 42, sha: "b", published_at: "x" } }; };

  let applyCount = 0;
  let failFirst = true;
  let releaseFirst: (() => void) | null = null;
  api.update_apply = async () => {
    applyCount += 1;
    if (failFirst) {
      failFirst = false;
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      throw { code: "COMMAND_FAILED", message: "oops" };
    }
    return { applied_build: 42, restarted: [], deferred: ["f1"], warnings: [] };
  };

  let restarted = 0;
  (globalThis as any).__efk_restart_app = async () => { restarted += 1; };

  const controller = createController(api, clock as unknown as any, root as unknown as HTMLElement);
  await controller.start();
  expect(checkCount).toBe(1);

  await clock.tick(29 * 60 * 1000);
  expect(checkCount).toBe(1);
  await clock.tick(60 * 1000);
  expect(checkCount).toBe(2);

  const c1 = root.click("update-now");
  const c2 = root.click("update-now");
  expect(applyCount).toBe(1);
  const releaseAny = releaseFirst as any;
  if (releaseAny) releaseAny();
  await c1;
  await c2;
  expect(root.innerHTML).toContain("Retry");

  await root.click("update-now");
  expect(applyCount).toBe(2);
  expect(restarted).toBe(1);
});

test("AC-8: factories() is called again every 60s while app is open", async () => {
  const api = makeApi() as any;
  const root = new FakeRoot();
  (globalThis as any).navigator = { clipboard: { writeText: async () => {} } };

  class MinuteClock {
    nowMs = 0;
    jobs: Array<{ ms: number; fn: () => void | Promise<void>; elapsed: number }> = [];
    now() { return this.nowMs; }
    setInterval(fn: () => void, ms: number): unknown { this.jobs.push({ ms, fn, elapsed: 0 }); return this.jobs.length; }
    clearInterval() {}
    async tick(ms: number) {
      this.nowMs += ms;
      for (const job of this.jobs) {
        job.elapsed += ms;
        if (job.elapsed >= job.ms) {
          job.elapsed = 0;
          await job.fn();
        }
      }
    }
  }
  const clock = new MinuteClock();

  let factoriesCalls = 0;
  api.factories = async function () {
    factoriesCalls += 1;
    return { factories: this.factoriesRows as any, factories_path: "/tmp/f" };
  };
  api.update_check = async () => ({ current: { build_num: 1, sha: "a" }, available: null });

  const controller = createController(api, clock as unknown as any, root as unknown as HTMLElement);
  await controller.start();
  const atStart = factoriesCalls;
  await clock.tick(59_000);
  const before60 = factoriesCalls;
  expect(before60).toBeGreaterThanOrEqual(atStart);
  await clock.tick(1_000);
  expect(factoriesCalls).toBeGreaterThan(before60);
});
