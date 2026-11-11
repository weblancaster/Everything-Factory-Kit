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

test("AC-5: run-loop retries a submit that first fails with BOARD_LOCKED and then succeeds, ending with outcome submitted and exactly one submitted event", async () => {
  const ctx = mkCtx();
  await setupFactory(ctx);

  // Set EFK_LOCK_WAIT_MS to a short timeout so lock acquisition fails quickly with BOARD_LOCKED
  const origLockWait = process.env.EFK_LOCK_WAIT_MS;
  process.env.EFK_LOCK_WAIT_MS = "1000";

  // Worker command that acquires the lock (simulating a concurrent process holding board lock)
  // then holds it for 1.5s after writing result.json before releasing it.
  const workerScript = join(ctx.root, "worker.ts");
  writeFileSync(
    workerScript,
    `import { writeFileSync, mkdirSync } from "node:fs";
import { acquireLock } from "${join(import.meta.dir, "../src/lock")}";

const runId = process.env.EFK_RUN_ID!;
const runDir = process.env.EFK_RUN_DIR!;
const artDir = ".factory/artifacts/" + runId;

mkdirSync(artDir, { recursive: true });
writeFileSync(artDir + "/post.txt", "hello");
writeFileSync(runDir + "/result.json", JSON.stringify({ summary: "ok", artifacts: [artDir + "/post.txt"] }));

// Acquire board lock right before worker finishes, and hold it in a background lock holder
const ctx = { root: process.cwd(), now: () => new Date() };
const lock = acquireLock(ctx as any);
// Sleep 1500ms while holding lock, then release
await new Promise((r) => setTimeout(r, 1500));
lock.release();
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
