import { expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, FIXTURES, mkCtx } from "./helpers";
import { readEvents } from "../src/events";
import type { Ctx } from "../src/ctx";

type Obj = Record<string, unknown>;

const postWorker =
  'd=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; printf "ok" > $d/post.txt; printf \'{"summary":"ok","artifacts":[".factory/artifacts/%s/post.txt"]}\' $EFK_RUN_ID > $EFK_RUN_DIR/result.json';

async function setupFactory(ctx: Ctx) {
  const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
  d.adapters = { stub: { mode: "run", worker_cmd: postWorker } };
  const w = (d.roles as Obj[]).find((r) => r.id === "writer") as Obj;
  w.adapter = "stub";
  w.env_allow = ["PATH"];
  const dir = join(ctx.root, "draft");
  mkdirSync(dir, { recursive: true });
  cpSync(join(FIXTURES, "checks"), join(dir, "checks"), { recursive: true });
  writeFileSync(join(dir, "draft.json"), JSON.stringify(d));
  expect((await cli(ctx, "init", "--from", join(dir, "draft.json"))).code).toBe(0);
  await cli(ctx, "plan", "add", join(FIXTURES, "social-plan.yaml"));
  expect((await cli(ctx, "approve", "s1")).code).toBe(0);
  return ctx;
}

// measured p95 3230ms x3
test("AC-5: run-loop retries a submit that first fails with BOARD_LOCKED and then succeeds, ending with outcome submitted and exactly one submitted event", async () => {
  const ctx = mkCtx();
  await setupFactory(ctx);

  // Set EFK_LOCK_WAIT_MS to a short timeout so lock acquisition fails quickly with BOARD_LOCKED
  const origLockWait = process.env.EFK_LOCK_WAIT_MS;
  process.env.EFK_LOCK_WAIT_MS = "1000";

  // Worker command that writes result.json, then spawns a detached helper process
  // that holds the board lock for ~1.5s after the worker exits.
  // This guarantees run-loop encounters BOARD_LOCKED when it calls submit().
  const lockHelper = join(ctx.root, "lock-helper.ts");
  writeFileSync(
    lockHelper,
    `import { acquireLock } from "${join(import.meta.dir, "../src/lock")}";
const ctx = { root: process.cwd(), now: () => new Date() };
const lock = acquireLock(ctx as any);
await new Promise((r) => setTimeout(r, 1500));
lock.release();
`,
  );

  const workerScript = join(ctx.root, "worker.ts");
  writeFileSync(
    workerScript,
    `import { writeFileSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";

const runId = process.env.EFK_RUN_ID!;
const runDir = process.env.EFK_RUN_DIR!;
const artDir = ".factory/artifacts/" + runId;

mkdirSync(artDir, { recursive: true });
writeFileSync(artDir + "/post.txt", "hello");
writeFileSync(runDir + "/result.json", JSON.stringify({ summary: "ok", artifacts: [artDir + "/post.txt"] }));

// Spawn detached lock holder that runs after worker exits
const helper = spawn(process.execPath, ["${lockHelper}"], {
  detached: true,
  stdio: "ignore",
}, 10000);
helper.unref();

// Brief pause to allow the helper to acquire the lock before worker exits
import { existsSync } from "node:fs";
const lockPath = ".factory/lock";
for (let i = 0; i < 50; i++) {
  if (existsSync(lockPath)) break;
  await new Promise((r) => setTimeout(r, 20));
}

`,
  );

  // Update writer adapter to run this worker
  const cfgPath = join(ctx.root, ".factory", "efk.yaml");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as any;
  cfg.adapters.stub.worker_cmd = `${process.execPath} ${workerScript}`;
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  try {
    const r = await cli(ctx, "run-loop", "--role", "writer", "--once");
    expect(r.code).toBe(0);
    const runs = (JSON.parse(r.out) as { runs: Array<{ outcome: string; exit_code: number }> }).runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]?.outcome).toBe("submitted");
    expect(runs[0]?.exit_code).toBe(0);

    const submittedEvents = readEvents(ctx).filter((e) => e.event === "submitted");
    expect(submittedEvents).toHaveLength(1);
  } finally {
    if (origLockWait !== undefined) process.env.EFK_LOCK_WAIT_MS = origLockWait;
    else delete process.env.EFK_LOCK_WAIT_MS;
  }
}, 30000);

async function expiryRun(ctx: Ctx, worker: string) {
  await setupFactory(ctx);
  const cfgPath = join(ctx.root, ".factory", "efk.yaml");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as any;
  cfg.adapters.stub.worker_cmd = worker;
  cfg.budgets.wall_sec = 1;
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const r = await cli(ctx, "run-loop", "--role", "writer", "--once");
  expect(r.code).toBe(0);
  return readEvents(ctx);
}

test("T6 salvage: expired claim with a valid result.json is submitted (salvaged), not requeued, attempt unchanged", async () => {
  const ctx = mkCtx();
  const ev = await expiryRun(ctx, `${postWorker}; sleep 5`);
  const sub = ev.filter((e) => e.event === "submitted");
  expect(sub).toHaveLength(1);
  expect((sub[0] as Obj).salvaged).toBe(true);
  expect(sub[0]?.attempt).toBe(1);
  expect(ev.filter((e) => e.event === "CLAIM_EXPIRED")).toHaveLength(0);
}, 30000);

test("T6 salvage: expired claim with an invalid result.json keeps the CLAIM_EXPIRED requeue", async () => {
  const ctx = mkCtx();
  const ev = await expiryRun(ctx, `printf 'nope' > $EFK_RUN_DIR/result.json; sleep 5`);
  expect(ev.filter((e) => e.event === "submitted")).toHaveLength(0);
  expect(ev.filter((e) => e.event === "CLAIM_EXPIRED")).toHaveLength(1);
}, 30000);
